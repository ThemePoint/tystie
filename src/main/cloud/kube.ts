import { execFile, spawn, type ChildProcess } from 'node:child_process';
import type { KubeNamespaces, KubePort, KubeProxyRoute, KubeSecretInfo, KubeSecretRef, KubeSelection, KubeTarget } from '../../shared/ipc';
import { missingToolMessage } from '../../shared/cliTools';
import { toolCommand, toolEnv } from './toolEnv';
import { commandInvocation, platform } from '../platform';

/**
 * Cloud SQL instances with only a private IP can be reached through a Cloud SQL Auth Proxy that runs
 * inside a GKE cluster in the same VPC: `kubectl port-forward` brings its port to 127.0.0.1.
 * The proxies are found by scanning the deployments of every kubectl context (or of one fixed context)
 * for a cloud-sql-proxy image.
 */

const CACHE_TTL_MS = 10 * 60 * 1000;
const CONTEXT_TIMEOUT_MS = 20_000;
const FORWARD_TIMEOUT_MS = 20_000;

function kubectl(args: string[], timeout: number = CONTEXT_TIMEOUT_MS): Promise<string> {
	return new Promise((resolve, reject) => {
		let run: ReturnType<typeof commandInvocation>;
		try {
			// A kubectl.cmd on Windows runs through cmd.exe with checked arguments (see platform.ts).
			run = commandInvocation(toolCommand('kubectl'), args);
		} catch (err) {
			return reject(err as Error);
		}
		execFile(run.file, run.args, { timeout, maxBuffer: 64 * 1024 * 1024, env: toolEnv(), windowsHide: true, windowsVerbatimArguments: run.windowsVerbatimArguments }, (err, stdout, stderr) => {
			if (!err) return resolve(stdout);
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(missingToolMessage('kubectl', platform)));
			reject(new Error(err.killed ? 'kubectl did not answer in time' : (stderr || err.message).trim().split('\n').pop()));
		});
	});
}

interface Container {
	image?: string;
	command?: string[];
	args?: string[];
}
interface Deployment {
	metadata: { name: string; namespace: string };
	spec?: { template?: { spec?: { containers?: Container[]; initContainers?: Container[] } } };
	status?: { readyReplicas?: number };
}

const INSTANCE_ARG = /^[a-z0-9-]+(:[a-z0-9-.]+)?:[a-z0-9-]+:[a-z0-9-]+(\?.*)?$/i;

async function scanContext(context: string): Promise<KubeProxyRoute[]> {
	const items = (JSON.parse(await kubectl(['--context', context, 'get', 'deployments', '--all-namespaces', '-o', 'json'])) as { items?: Deployment[] }).items ?? [];
	const routes: KubeProxyRoute[] = [];
	for (const item of items) {
		const spec = item.spec?.template?.spec ?? {};
		for (const container of [...(spec.containers ?? []), ...(spec.initContainers ?? [])]) {
			if (!/cloud-sql-proxy|cloudsql-proxy|cloud_sql_proxy/.test(container.image ?? '')) continue;
			const args = [...(container.command ?? []), ...(container.args ?? [])];
			const portArg = args.find(a => /^--port[= ]\d+$/.test(a));
			const basePort = portArg ? Number(portArg.split(/[= ]/)[1]) : 5432;
			args.filter(a => !a.startsWith('-') && INSTANCE_ARG.test(a)).forEach((arg, index) => {
				const instance = arg.split('?')[0];
				const port = /[?&]port=(\d+)/.exec(arg)?.[1];
				routes.push({
					id: `${context}/${item.metadata.namespace}/${item.metadata.name}`,
					instanceConnectionName: instance,
					context,
					namespace: item.metadata.namespace,
					deployment: item.metadata.name,
					// One proxy serving several instances gives them consecutive ports unless set per instance.
					targetPort: port ? Number(port) : basePort + index,
					ready: (item.status?.readyReplicas ?? 0) > 0,
				});
			});
		}
	}
	return routes;
}

/** Proxies found per context; a context that could not be read is not cached and is tried again next time. */
const cache = new Map<string, { at: number; routes: KubeProxyRoute[] }>();
const inflight = new Map<string, Promise<KubeProxyRoute[]>>();

async function routesIn(context: string, refresh: boolean): Promise<KubeProxyRoute[]> {
	const hit = cache.get(context);
	if (!refresh && hit && Date.now() - hit.at <= CACHE_TTL_MS) return hit.routes;
	let pending = inflight.get(context);
	if (!pending) {
		pending = scanContext(context).finally(() => inflight.delete(context));
		inflight.set(context, pending);
	}
	const routes = await pending;
	cache.set(context, { at: Date.now(), routes });
	return routes;
}

/**
 * Proxies that serve `instanceConnectionName`, best first (running, dedicated). Only in `context` when
 * one is given, otherwise in every kubectl context.
 */
export async function findProxies(instanceConnectionName: string, refresh: boolean = false, context?: string): Promise<{ routes: KubeProxyRoute[]; errors: string[] }> {
	const contexts = context ? [context] : await listContexts();
	const results = await Promise.allSettled(contexts.map(c => routesIn(c, refresh)));
	const routes: KubeProxyRoute[] = [];
	const errors: string[] = [];
	results.forEach((r, i) => (r.status === 'fulfilled' ? routes.push(...r.value) : errors.push(`${contexts[i]}: ${(r.reason as Error).message}`)));
	return filterRoutes(routes, errors, instanceConnectionName);
}

function filterRoutes(found: KubeProxyRoute[], errors: string[], instanceConnectionName: string): { routes: KubeProxyRoute[]; errors: string[] } {
	const routes = found
		.filter(r => r.instanceConnectionName === instanceConnectionName)
		.sort((a, b) => Number(b.ready) - Number(a.ready) || Number(b.deployment.endsWith('cloud-sql-proxy')) - Number(a.deployment.endsWith('cloud-sql-proxy')) || a.id.localeCompare(b.id));
	return { routes, errors };
}

// ---- browsing a cluster for the proxy settings ----

export const listContexts = async (): Promise<string[]> =>
	(await kubectl(['config', 'get-contexts', '-o', 'name'], 5000))
		.split('\n')
		.map(s => s.trim())
		.filter(Boolean);

export async function listNamespaces(context: string): Promise<KubeNamespaces> {
	const [items, config] = await Promise.all([
		kubectl(['--context', context, 'get', 'namespaces', '-o', 'json']).then(out => (JSON.parse(out) as { items?: { metadata: { name: string } }[] }).items ?? []),
		// The namespace the context is set to (`kubectl config set-context --namespace`), to preselect it.
		kubectl(['config', 'view', '-o', 'json'], 5000)
			.then(out => (JSON.parse(out) as { contexts?: { name: string; context?: { namespace?: string } }[] }).contexts?.find(c => c.name === context)?.context?.namespace ?? null)
			.catch(() => null),
	]);
	const names = items.map(i => i.metadata.name).sort();
	return { names, preferred: config && names.includes(config) ? config : names.includes('default') ? 'default' : null };
}

interface PortSpec {
	port?: number;
	containerPort?: number;
	name?: string;
}
interface Workload {
	kind: string;
	metadata: { name: string };
	spec?: { ports?: PortSpec[]; replicas?: number; containers?: { ports?: PortSpec[] }[]; template?: { spec?: { containers?: { ports?: PortSpec[] }[] } } };
	status?: { readyReplicas?: number; phase?: string; containerStatuses?: { ready?: boolean }[] };
}

const portsOf = (specs: PortSpec[], key: 'port' | 'containerPort'): KubePort[] => {
	const seen = new Map<number, KubePort>();
	for (const spec of specs) {
		const port = spec[key];
		if (typeof port === 'number' && !seen.has(port)) seen.set(port, spec.name ? { port, name: spec.name } : { port });
	}
	return [...seen.values()];
};

/** Services, deployments, statefulsets and pods of a namespace with their ports and how many pods are ready. */
export async function listTargets(context: string, namespace: string): Promise<KubeTarget[]> {
	const items = (JSON.parse(await kubectl(['--context', context, '-n', namespace, 'get', 'services,deployments,statefulsets,pods', '-o', 'json'])) as { items?: Workload[] }).items ?? [];
	const containerPorts = (containers: { ports?: PortSpec[] }[] = []): KubePort[] =>
		portsOf(
			containers.flatMap(c => c.ports ?? []),
			'containerPort',
		);
	const targets: KubeTarget[] = [];
	for (const item of items) {
		const kind = item.kind.toLowerCase();
		if (kind === 'service') targets.push({ target: `service/${item.metadata.name}`, ports: portsOf(item.spec?.ports ?? [], 'port') });
		else if (kind === 'pod') {
			// Finished pods (jobs, evicted ones) can not be forwarded to.
			if (item.status?.phase === 'Succeeded' || item.status?.phase === 'Failed') continue;
			const statuses = item.status?.containerStatuses ?? [];
			targets.push({ target: `pod/${item.metadata.name}`, ports: containerPorts(item.spec?.containers), ready: `${statuses.filter(c => c.ready).length}/${statuses.length || (item.spec?.containers ?? []).length}` });
		} else targets.push({ target: `${kind}/${item.metadata.name}`, ports: containerPorts(item.spec?.template?.spec?.containers), ready: `${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 1}` });
	}
	return targets;
}

// ---- label selectors and Secrets ----

interface PodItem {
	metadata: { name: string; deletionTimestamp?: string };
	status?: { phase?: string; conditions?: { type: string; status: string }[] };
}

/** Pods a label selector matches, ready ones first (running, all containers ready, not being deleted). */
export async function selectPods(context: string, namespace: string, selector: string): Promise<KubeSelection> {
	const items = (JSON.parse(await kubectl(['--context', context, '-n', namespace, 'get', 'pods', `--selector=${selector}`, '-o', 'json'])) as { items?: PodItem[] }).items ?? [];
	const ready = (p: PodItem): boolean => p.status?.phase === 'Running' && !p.metadata.deletionTimestamp && !!p.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True');
	const pods = items.map(p => ({ name: p.metadata.name, ready: ready(p) })).sort((a, b) => Number(b.ready) - Number(a.ready) || a.name.localeCompare(b.name));
	return { pods };
}

/** The pod to forward to for a selector, as `pod/<name>`. */
export async function pickPod(context: string, namespace: string, selector: string): Promise<string> {
	const { pods } = await selectPods(context, namespace, selector);
	const pod = pods.find(p => p.ready);
	if (pod) return `pod/${pod.name}`;
	throw new Error(pods.length ? `None of the ${pods.length} pods matching ${selector} in ${namespace} is running and ready` : `No pod in ${namespace} matches the label selector ${selector}`);
}

/**
 * Secrets of a namespace with the names of their keys. A go-template prints only names and keys, so
 * the values never leave kubectl. Service account tokens and Helm releases are left out.
 */
export async function listSecrets(context: string, namespace: string): Promise<KubeSecretInfo[]> {
	const template = '{{range .items}}{{.metadata.name}}{{"\\t"}}{{.type}}{{range $k, $v := .data}}{{"\\t"}}{{$k}}{{end}}{{"\\n"}}{{end}}';
	const out = await kubectl(['--context', context, '-n', namespace, 'get', 'secrets', '-o', `go-template=${template}`]);
	return out
		.split('\n')
		.filter(Boolean)
		.map(line => line.split('\t'))
		.filter(([, type]) => type !== 'kubernetes.io/service-account-token' && type !== 'helm.sh/release.v1')
		.map(([name, , ...keys]) => ({ name, keys: keys.sort() }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Reads the login from a Secret (`kubectl get secret -o jsonpath={.data}`) and decodes it here. The
 * values are only returned, never logged or written anywhere.
 */
export async function readSecret(context: string, namespace: string, ref: KubeSecretRef): Promise<{ user?: string; password: string }> {
	const raw = await kubectl(['--context', context, '-n', namespace, 'get', 'secret', ref.name, '-o', 'jsonpath={.data}']).catch((err: Error) => {
		if (/NotFound|not found/i.test(err.message)) throw new Error(`The Secret ${ref.name} does not exist in ${namespace}`);
		if (/forbidden/i.test(err.message)) throw new Error(`You may not read the Secret ${ref.name} in ${namespace} (kubectl: forbidden)`);
		throw new Error(`Could not read the Secret ${ref.name}: ${err.message}`);
	});
	let data: Record<string, unknown>;
	try {
		data = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
	} catch {
		throw new Error(`kubectl returned the Secret ${ref.name} in a form tystie can not read`);
	}
	const value = (key: string): string => {
		const encoded = data[key];
		if (typeof encoded !== 'string') throw new Error(`The Secret ${ref.name} has no key ${key}`);
		return Buffer.from(encoded, 'base64').toString('utf8');
	};
	return { password: value(ref.passwordKey), ...(ref.userKey ? { user: value(ref.userKey) } : {}) };
}

export interface Forward {
	context: string;
	namespace: string;
	target: string;
	/** Picks the target anew each time the tunnel opens (a label selector: the pod may have been replaced). */
	resolveTarget?: () => Promise<string>;
	/**
	 * Whether the target still serves (checked every WATCH_MS). kubectl keeps running when its pod goes
	 * away and only fails the next connection; with this the tunnel moves to another pod before that.
	 */
	stillServes?: (target: string) => Promise<boolean>;
	port: number;
	/** Fixed local port; without one kubectl picks a free one. */
	localPort?: number;
}
export interface ForwardEvents {
	/** The tunnel broke (pod restarted, idle timeout, network) and is being opened again. */
	lost?: (reason: string) => void;
	/** It is open again, on the same local port. */
	restored?: () => void;
}

const RESTART_DELAYS_MS = [500, 1000, 2000, 5000, 10_000, 30_000];
const WATCH_MS = 10_000;

/** Whether a pod is still running, ready and not being deleted; a failed check counts as still serving. */
export async function podServes(context: string, namespace: string, target: string): Promise<boolean> {
	const name = target.replace(/^pod\//, '');
	try {
		const pod = JSON.parse(await kubectl(['--context', context, '-n', namespace, 'get', 'pod', name, '-o', 'json'], 10_000)) as PodItem;
		return pod.status?.phase === 'Running' && !pod.metadata.deletionTimestamp && !!pod.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True');
	} catch (err) {
		return !/NotFound|not found/i.test((err as Error).message);
	}
}

/** One `kubectl port-forward` run; resolves with the local port once it accepts connections. */
function forwardOnce(forward: Forward, target: string, localPort: number | undefined, signal?: AbortSignal): Promise<{ port: number; proc: ChildProcess; ended: Promise<string> }> {
	return new Promise((resolve, reject) => {
		let run: ReturnType<typeof commandInvocation>;
		try {
			run = commandInvocation(toolCommand('kubectl'), ['--context', forward.context, '-n', forward.namespace, 'port-forward', '--address', '127.0.0.1', target, `${localPort ?? ''}:${forward.port}`]);
		} catch (err) {
			return reject(err as Error);
		}
		const proc = spawn(run.file, run.args, {
			stdio: ['ignore', 'pipe', 'pipe'],
			env: toolEnv(),
			windowsHide: true,
			windowsVerbatimArguments: run.windowsVerbatimArguments,
		});
		let stderr = '';
		let settled = false;
		let endedWith: (reason: string) => void = () => undefined;
		const ended = new Promise<string>(r => (endedWith = r));
		const lastLine = (): string => stderr.trim().split('\n').pop() ?? '';
		const onAbort = (): void => fail('Connecting was cancelled');
		const fail = (message: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			proc.kill();
			reject(new Error(message));
		};
		if (signal?.aborted) return onAbort();
		signal?.addEventListener('abort', onAbort, { once: true });
		const timer = setTimeout(() => fail('kubectl port-forward did not become ready in time'), FORWARD_TIMEOUT_MS);
		proc.stdout.on('data', (chunk: Buffer) => {
			const port = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(chunk.toString())?.[1];
			if (!port || settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve({ port: Number(port), proc, ended });
		});
		proc.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString();
			// A broken connection to the pod is only reported here; kubectl keeps running but forwards nothing any more.
			if (settled && /lost connection to pod|error forwarding port|an error occurred forwarding/i.test(chunk.toString())) proc.kill();
		});
		proc.on('error', (err: NodeJS.ErrnoException) => fail(err.code === 'ENOENT' ? missingToolMessage('kubectl', platform) : err.message));
		proc.on('exit', code => {
			const line = lastLine();
			endedWith(line || `code ${code}`);
			if (/address already in use|unable to listen on port/i.test(line)) fail(`Local port ${localPort} is already in use. Choose another one or leave it empty`);
			else fail(`kubectl port-forward ended (code ${code}): ${line}`);
		});
	});
}

/**
 * Starts `kubectl port-forward` to a target; resolves once it accepts connections. If the tunnel breaks
 * later (a pod restarts, kubectl's idle timeout, a network hiccup) it is opened again on the same local
 * port, so the database driver can simply reconnect. `signal` stops a port-forward that is still starting.
 */
export async function portForward(forward: Forward, signal?: AbortSignal, events: ForwardEvents = {}): Promise<{ port: number; stop: () => void }> {
	const targetNow = (): Promise<string> => (forward.resolveTarget ? forward.resolveTarget() : Promise.resolve(forward.target));
	const first = await forwardOnce(forward, forward.target, forward.localPort, signal);
	const port = first.port;
	let current: ChildProcess | null = first.proc;
	let currentTarget = forward.target;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let checking = false;
	const watch = forward.stillServes
		? setInterval(() => {
				const proc = current;
				if (!proc || checking || stopped) return;
				checking = true;
				void forward.stillServes?.(currentTarget).then(serves => {
					checking = false;
					// Ending kubectl makes the tunnel open again, to a pod that serves.
					if (!serves && proc === current && !stopped) proc.kill();
				});
			}, WATCH_MS)
		: undefined;
	watch?.unref();
	const keep = (ended: Promise<string>): void =>
		void ended.then(reason => {
			if (stopped) return;
			current = null;
			events.lost?.(reason);
			restart(0);
		});
	const restart = (attempt: number): void => {
		timer = setTimeout(
			() => {
				if (stopped) return;
				targetNow()
					.then(target => {
						currentTarget = target;
						return forwardOnce(forward, target, port);
					})
					.then(
						next => {
							if (stopped) return void next.proc.kill();
							current = next.proc;
							events.restored?.();
							keep(next.ended);
						},
						() => restart(attempt + 1),
					);
			},
			RESTART_DELAYS_MS[Math.min(attempt, RESTART_DELAYS_MS.length - 1)],
		);
	};
	keep(first.ended);
	return {
		port,
		stop: () => {
			stopped = true;
			clearTimeout(timer);
			clearInterval(watch);
			current?.kill();
		},
	};
}
