import { computed, provide, reactive, ref, watch } from 'vue';
import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN, HOSTNAME_PATTERN, awsRegionFromHost, getCloudProvider, getPlatform, isServerPlatform, transportsOf, type PlatformDefinition, type PlatformId, type ServerPlatform } from '../../../shared/platforms';
import type { UrlFields } from '../../../shared/connectionUrl';
import type { Connection, ConnectionInput, ConnectionSecrets } from '../../../shared/ipc';
import { isTlsSupported, legacyTlsParams, sshUnsupported, tlsFromParams, tlsSupport } from '../../../shared/connectionSecurity';
import { CONNECTION_FORM, type ConnectionFormState, type FieldErrors, type IapFormState, type ProxyFormState, type RelayFormState, type SshFormState, type SsmFormState, type TlsFormState } from './formContext';
import { GCP_NAME_PATTERN, GCP_PROJECT_PATTERN, GCP_REGION_PATTERN, GCP_ZONE_PATTERN, KUBE_SECRET_KEY_PATTERN, KUBE_SECRET_PATTERN, KUBE_SELECTOR_PATTERN, SSM_INSTANCE_ID_PATTERN, SSM_INSTANCE_NAME_PATTERN } from '../../../shared/proxies';
import { cloudFormOf, initialCloudStates } from './cloud';

type Translate = (key: string) => string;

export const NO_CATEGORY = '__none__';

const defaultPort = (p: PlatformDefinition): string => (isServerPlatform(p) ? String(p.defaultPort) : '');
/** The namespace host of an Event Hubs connection string, if it has one. */
export function eventHubsHost(connectionString: string): string | null {
	const match = /(?:^|;)\s*Endpoint\s*=\s*sb:\/\/([^/;\s]+)/i.exec(connectionString);
	return match ? match[1].toLowerCase() : null;
}

const emptySsh = (): SshFormState => ({ host: '', port: '22', user: '', auth: 'agent', keyPath: '', password: '', passphrase: '', localPort: '' });
const emptyTls = (): TlsFormState => ({ mode: '', caFile: '', certFile: '', keyFile: '', keyPassword: '' });
const emptySsm = (): SsmFormState => ({ by: 'id', instanceId: '', instanceName: '', region: '', profile: '', localPort: '' });
const emptyIap = (): IapFormState => ({ to: 'instance', project: '', zone: '', instance: '', region: '', network: '', destGroup: '', localPort: '' });
const emptyRelay = (): RelayFormState => ({ host: '', port: '', user: '', password: '', tls: false, localPort: '' });
const emptyProxy = (): ProxyFormState => ({
	kind: 'none',
	context: '',
	namespace: '',
	target: '',
	port: '',
	localPort: '',
	targetMode: 'name',
	selector: '',
	secretName: '',
	secretPasswordKey: '',
	secretUserKey: '',
	ssh: emptySsh(),
	ssm: emptySsm(),
	iap: emptyIap(),
	relay: emptyRelay(),
});
const portText = (n: number | undefined): string => (n ? String(n) : '');

/**
 * State, platform rules, validation and conversion of the connection form. Provides the context the
 * section components inject (see formContext.ts). Everything platform-specific comes from the
 * platform registry, so a new platform needs no changes here.
 */
export function createConnectionForm(options: { engine: PlatformId; categoryId: string; t: Translate; initial?: Connection }) {
	const { t } = options;
	const first = getPlatform(options.engine);

	const form = reactive<ConnectionFormState>({
		engine: options.engine,
		name: '',
		categoryId: options.categoryId,
		transport: 'host',
		host: '',
		port: defaultPort(first),
		auth: isServerPlatform(first) ? first.authMethods[0] : 'none',
		database: '',
		user: '',
		password: '',
		params: {},
		paramSecrets: {},
		filePath: '',
		environment: '',
		readOnly: false,
		cloudProvider: (isServerPlatform(first) && first.cloudProviders[0]) || 'gcp',
		cloud: initialCloudStates(),
		proxy: emptyProxy(),
		tls: emptyTls(),
	});
	// Editing: start from the stored connection. Done before the watchers below exist, so nothing is reset.
	const initial = options.initial;
	if (initial) {
		const p = getPlatform(initial.engine);
		Object.assign(form, {
			engine: initial.engine,
			name: initial.name,
			host: initial.host ?? '',
			port: initial.port ? String(initial.port) : defaultPort(p),
			database: initial.database,
			user: initial.user,
			params: { ...initial.params },
			filePath: initial.filePath ?? '',
			environment: initial.environment ?? '',
			readOnly: !!initial.readOnly,
		});
		const px = initial.proxy;
		if (px?.kind === 'kubectl')
			Object.assign(form.proxy, {
				context: px.context ?? '',
				namespace: px.namespace ?? '',
				target: px.target ?? '',
				port: portText(px.port),
				localPort: portText(px.localPort),
				targetMode: px.selector ? 'selector' : 'name',
				selector: px.selector ?? '',
				secretName: px.secret?.name ?? '',
				secretPasswordKey: px.secret?.passwordKey ?? '',
				secretUserKey: px.secret?.userKey ?? '',
			});
		else if (px?.kind === 'ssh') form.proxy.ssh = { ...emptySsh(), host: px.host, port: String(px.port), user: px.user, auth: px.auth, keyPath: px.keyPath ?? '', localPort: portText(px.localPort) };
		else if (px?.kind === 'ssm') form.proxy.ssm = { by: px.instanceName ? 'name' : 'id', instanceId: px.instanceId ?? '', instanceName: px.instanceName ?? '', region: px.region, profile: px.profile ?? '', localPort: portText(px.localPort) };
		else if (px?.kind === 'iap')
			form.proxy.iap = {
				to: px.instance ? 'instance' : 'network',
				project: px.project,
				zone: px.zone ?? '',
				instance: px.instance ?? '',
				region: px.region ?? '',
				network: px.network ?? '',
				destGroup: px.destGroup ?? '',
				localPort: portText(px.localPort),
			};
		else if (px?.kind === 'socks5' || px?.kind === 'http') form.proxy.relay = { ...emptyRelay(), host: px.host, port: String(px.port), user: px.user ?? '', tls: px.kind === 'http' && !!px.tls, localPort: portText(px.localPort) };
		if (px) form.proxy.kind = px.kind;
		if (initial.tls) form.tls = { ...emptyTls(), ...initial.tls };
		// TLS options in the URL become the connection's own settings (saved with the next save).
		else takeTlsFromParams();
		if (isServerPlatform(p) && !initial.cloud) form.auth = initial.auth;
		if (initial.cloud) {
			form.transport = 'cloud';
			form.cloudProvider = initial.cloud.provider;
			(form.cloud as Record<string, unknown>)[initial.cloud.provider] = cloudFormOf(initial.cloud.provider).fromTarget(initial.cloud);
		}
	}

	/** Moves the TLS options of the URL parameters into the SSL/TLS settings. */
	function takeTlsFromParams(): void {
		const found = tlsFromParams(form.engine, form.params);
		if (!found) return;
		form.tls = { ...emptyTls(), ...found.tls, keyPassword: found.keyPassword ?? '' };
		const legacy = new Set(legacyTlsParams(form.engine).map(k => k.toLowerCase()));
		form.params = Object.fromEntries(Object.entries(form.params).filter(([k]) => !legacy.has(k.toLowerCase())));
	}

	const touched = ref<boolean>(false);
	const platform = computed(() => getPlatform(form.engine));

	/** Set when a pasted URL switches the platform, so the port from the URL is kept. */
	let keepPort = false;

	// Keep the other choices valid for the newly picked platform.
	watch(
		() => form.engine,
		(engine, previous) => {
			const p = getPlatform(engine);
			// The port follows the platform only while it still holds the previous platform's default.
			if (!keepPort && form.port === defaultPort(getPlatform(previous))) form.port = defaultPort(p);
			keepPort = false;
			if (!transportsOf(p).includes(form.transport)) form.transport = 'host';
			if (isServerPlatform(p)) {
				if (!p.authMethods.includes(form.auth)) form.auth = p.authMethods[0];
				// An API endpoint (BigQuery): host and port are not the user's to choose.
				if (p.form?.fixedHost) {
					form.host = p.form.fixedHost.host;
					form.port = String(p.form.fixedHost.port);
				} else if (previous && isServerPlatform(getPlatform(previous)) && (getPlatform(previous) as ServerPlatform).form?.fixedHost?.host === form.host) form.host = '';
				if (p.cloudProviders.length > 0 && !p.cloudProviders.includes(form.cloudProvider)) form.cloudProvider = p.cloudProviders[0];
			}
			// A mode the new platform can not do goes back to its default.
			const support = tlsSupport(engine);
			if (form.tls.mode && (!isTlsSupported(support) || !support.modes.includes(form.tls.mode))) form.tls.mode = '';
		},
	);

	// Event Hubs: a pasted connection string names the namespace (Endpoint=sb://ns.servicebus.windows.net/).
	watch(
		() => form.password,
		value => {
			if (form.engine !== 'eventhubs' || form.host.trim()) return;
			const host = eventHubsHost(value);
			if (host) form.host = host;
		},
	);

	function applyUrl(fields: UrlFields): void {
		// A postgres:// URL pasted while Neon, TimescaleDB, … is picked keeps that platform.
		const engine = getPlatform(form.engine).variantOf === fields.engine ? form.engine : fields.engine;
		if (engine !== form.engine) keepPort = true;
		form.engine = engine;
		form.transport = 'host';
		form.host = fields.host;
		form.port = fields.port || defaultPort(getPlatform(fields.engine));
		form.database = fields.database;
		form.params = fields.params;
		takeTlsFromParams();
		if (fields.user) form.user = fields.user;
		if (fields.password) {
			form.password = fields.password;
			form.auth = 'password';
		} else if (fields.user && form.auth === 'none') {
			form.auth = 'password';
		}
	}

	/** The proxy applies to host connections and to Cloud SQL through its connector route. */
	const proxyApplies = computed(() => platform.value.kind === 'server' && (form.transport === 'host' || (form.cloudProvider === 'gcp' && form.cloud.gcp.route !== 'dataapi')));
	const proxyActive = (): boolean => form.proxy.kind === 'kubectl' && proxyApplies.value;
	/** An SSH tunnel: host connections of platforms that speak one TCP connection to one server. */
	const sshApplies = computed(() => platform.value.kind === 'server' && form.transport === 'host' && !sshUnsupported(form.engine));
	const sshActive = (): boolean => form.proxy.kind === 'ssh' && sshApplies.value;
	/** SSM, IAP, SOCKS5 and HTTP go where SSH goes: one TCP connection to the connection's host. */
	const hostTunnelActive = (): boolean => form.proxy.kind !== 'none' && form.proxy.kind !== 'kubectl' && sshApplies.value;
	/** IAP to an instance: the host is not used for routing, only as the certificate's name. */
	const hostOptional = (): boolean => hostTunnelActive() && form.proxy.kind === 'iap' && form.proxy.iap.to === 'instance';
	/** SSM's region: typed in, or the one in an RDS host name. */
	const ssmRegion = (): string => form.proxy.ssm.region.trim() || awsRegionFromHost(form.host) || '';
	/** SSL/TLS settings: host connections of platforms whose driver takes them (cloud logins set TLS themselves). */
	const tlsApplies = computed(() => platform.value.kind === 'server' && form.transport === 'host' && isTlsSupported(tlsSupport(form.engine)));
	const tlsActive = (): boolean => tlsApplies.value && !!form.tls.mode;
	const validPort = (value: string, min: number = 1): boolean => {
		const n = Number(value);
		return Number.isInteger(n) && n >= min && n <= 65535;
	};

	const errors = computed((): FieldErrors => {
		const e: FieldErrors = {};
		if (!form.name.trim()) e.name = t('connectionDialog.required');
		if (platform.value.kind === 'file') {
			if (!form.filePath) e.filePath = t('connectionDialog.required');
		} else if (form.transport === 'cloud') {
			Object.assign(e, cloudFormOf(form.cloudProvider).validate(form.cloud[form.cloudProvider], t, platform.value as ServerPlatform));
		} else if (!proxyActive()) {
			if (!form.host.trim() && !hostOptional()) e.host = t('connectionDialog.required');
			const port = Number(form.port);
			if (!Number.isInteger(port) || port < 1 || port > 65535) e.port = t('connectionDialog.invalidPort');
		}
		if (proxyActive()) {
			const p = form.proxy;
			// Cloud SQL finds its proxy by itself; elsewhere everything has to be given.
			const cloudSql = form.transport === 'cloud';
			const bySelector = !cloudSql && p.targetMode === 'selector';
			if (!cloudSql || p.target) {
				if (!p.context) e.proxyContext = t('connectionDialog.required');
				if (!p.namespace) e.proxyNamespace = t('connectionDialog.required');
				if (!cloudSql && !bySelector && !p.target) e.proxyTarget = t('connectionDialog.required');
			}
			if (bySelector) {
				if (!p.selector.trim()) e.proxySelector = t('connectionDialog.required');
				else if (!KUBE_SELECTOR_PATTERN.test(p.selector.trim())) e.proxySelector = t('transports.kube.invalidSelector');
			}
			if (!cloudSql && p.secretName) {
				if (!KUBE_SECRET_PATTERN.test(p.secretName)) e.proxySecret = t('transports.kube.invalidSecret');
				if (!p.secretPasswordKey) e.proxySecretPasswordKey = t('connectionDialog.required');
				else if (!KUBE_SECRET_KEY_PATTERN.test(p.secretPasswordKey)) e.proxySecretPasswordKey = t('transports.kube.invalidKey');
				if (p.secretUserKey && !KUBE_SECRET_KEY_PATTERN.test(p.secretUserKey)) e.proxySecretUserKey = t('transports.kube.invalidKey');
			}
			const port = Number(p.port);
			if ((!cloudSql || p.port) && (!Number.isInteger(port) || port < 1 || port > 65535)) e.proxyPort = t('connectionDialog.invalidPort');
			const local = Number(p.localPort);
			if (p.localPort.trim() && (!Number.isInteger(local) || local < 1024 || local > 65535)) e.proxyLocalPort = t('connectionDialog.proxy.invalidLocalPort');
		}
		if (sshActive()) {
			const ssh = form.proxy.ssh;
			if (!ssh.host.trim()) e.proxySshHost = t('connectionDialog.required');
			else if (!HOSTNAME_PATTERN.test(ssh.host.trim())) e.proxySshHost = t('connectionDialog.ssh.invalidHost');
			if (!validPort(ssh.port)) e.proxySshPort = t('connectionDialog.invalidPort');
			if (!ssh.user.trim()) e.proxySshUser = t('connectionDialog.required');
			if (ssh.auth === 'key' && !ssh.keyPath.trim()) e.proxySshKey = t('connectionDialog.required');
			if (ssh.localPort.trim() && !validPort(ssh.localPort, 1024)) e.proxySshLocalPort = t('connectionDialog.proxy.invalidLocalPort');
		}
		if (hostTunnelActive()) Object.assign(e, hostTunnelErrors());
		if (tlsActive() && form.tls.mode !== 'disable' && !!form.tls.certFile.trim() !== !!form.tls.keyFile.trim()) e[form.tls.certFile.trim() ? 'tlsKeyFile' : 'tlsCertFile'] = t('connectionDialog.tls.pairNeeded');
		return e;
	});
	/** Fields of SSM, IAP, SOCKS5 and HTTP. */
	function hostTunnelErrors(): FieldErrors {
		const e: FieldErrors = {};
		const required = t('connectionDialog.required');
		const local = (value: string, field: string): void => {
			if (value.trim() && !validPort(value, 1024)) e[field] = t('connectionDialog.proxy.invalidLocalPort');
		};
		const p = form.proxy;
		if (p.kind === 'ssm') {
			const ssm = p.ssm;
			if (ssm.by === 'id') {
				if (!ssm.instanceId.trim()) e.proxySsmInstance = required;
				else if (!SSM_INSTANCE_ID_PATTERN.test(ssm.instanceId.trim())) e.proxySsmInstance = t('transports.ssm.invalidInstanceId');
			} else if (!ssm.instanceName.trim()) e.proxySsmInstance = required;
			else if (!SSM_INSTANCE_NAME_PATTERN.test(ssm.instanceName.trim())) e.proxySsmInstance = t('transports.ssm.invalidInstanceName');
			const region = ssmRegion();
			if (!region) e.proxySsmRegion = required;
			else if (!AWS_REGION_PATTERN.test(region)) e.proxySsmRegion = t('transports.ssm.invalidRegion');
			if (ssm.profile.trim() && !AWS_PROFILE_PATTERN.test(ssm.profile.trim())) e.proxySsmProfile = t('transports.ssm.invalidProfile');
			local(ssm.localPort, 'proxySsmLocalPort');
		} else if (p.kind === 'iap') {
			const iap = p.iap;
			const name = (value: string, field: string, pattern: RegExp, optional: boolean = false): void => {
				if (!value.trim()) {
					if (!optional) e[field] = required;
				} else if (!pattern.test(value.trim())) e[field] = t('transports.iap.invalidName');
			};
			name(iap.project, 'proxyIapProject', GCP_PROJECT_PATTERN);
			if (iap.to === 'instance') {
				name(iap.zone, 'proxyIapZone', GCP_ZONE_PATTERN);
				name(iap.instance, 'proxyIapInstance', GCP_NAME_PATTERN);
			} else {
				name(iap.region, 'proxyIapRegion', GCP_REGION_PATTERN);
				name(iap.network, 'proxyIapNetwork', GCP_NAME_PATTERN);
				name(iap.destGroup, 'proxyIapDestGroup', GCP_NAME_PATTERN, true);
			}
			local(iap.localPort, 'proxyIapLocalPort');
		} else if (p.kind === 'socks5' || p.kind === 'http') {
			const relay = p.relay;
			if (!relay.host.trim()) e.proxyRelayHost = required;
			else if (!HOSTNAME_PATTERN.test(relay.host.trim())) e.proxyRelayHost = t('connectionDialog.ssh.invalidHost');
			if (!validPort(relay.port)) e.proxyRelayPort = t('connectionDialog.invalidPort');
			if (relay.user.length > 255) e.proxyRelayUser = t('transports.relay.tooLong');
			local(relay.localPort, 'proxyRelayLocalPort');
		}
		return e;
	}
	const shown = (field: string): string | undefined => (touched.value ? errors.value[field] : undefined);

	/** Marks the form as submitted; `true` when it is valid. */
	function check(): boolean {
		touched.value = true;
		return Object.keys(errors.value).length === 0;
	}

	function proxyInput(): Pick<ConnectionInput, 'proxy'> {
		if (!proxyActive()) return {};
		const p = form.proxy;
		// A selector and a Secret only for host connections; Cloud SQL logs in with IAM.
		const host = form.transport === 'host';
		const bySelector = host && p.targetMode === 'selector';
		return {
			proxy: {
				kind: 'kubectl',
				...(p.context ? { context: p.context } : {}),
				...(p.namespace ? { namespace: p.namespace } : {}),
				...(bySelector ? { selector: p.selector.trim() } : p.target ? { target: p.target } : {}),
				...(host && p.secretName ? { secret: { name: p.secretName, passwordKey: p.secretPasswordKey, ...(p.secretUserKey ? { userKey: p.secretUserKey } : {}) } } : {}),
				...(p.port ? { port: Number(p.port) } : {}),
				...(p.localPort.trim() ? { localPort: Number(p.localPort) } : {}),
			},
		};
	}

	/** SSM, IAP, SOCKS5 and HTTP as stored; only what the chosen variant uses. */
	function hostTunnelInput(): Pick<ConnectionInput, 'proxy'> {
		if (!hostTunnelActive()) return {};
		const p = form.proxy;
		const local = (value: string): { localPort?: number } => (value.trim() ? { localPort: Number(value) } : {});
		if (p.kind === 'ssm') {
			const ssm = p.ssm;
			return {
				proxy: {
					kind: 'ssm',
					...(ssm.by === 'id' ? { instanceId: ssm.instanceId.trim() } : { instanceName: ssm.instanceName.trim() }),
					region: ssmRegion(),
					...(ssm.profile.trim() ? { profile: ssm.profile.trim() } : {}),
					...local(ssm.localPort),
				},
			};
		}
		if (p.kind === 'iap') {
			const iap = p.iap;
			const scope = iap.to === 'instance' ? { zone: iap.zone.trim(), instance: iap.instance.trim() } : { region: iap.region.trim(), network: iap.network.trim(), ...(iap.destGroup.trim() ? { destGroup: iap.destGroup.trim() } : {}) };
			return { proxy: { kind: 'iap', project: iap.project.trim(), ...scope, ...local(iap.localPort) } };
		}
		if (p.kind === 'socks5' || p.kind === 'http') {
			const relay = p.relay;
			const common = { host: relay.host.trim(), port: Number(relay.port), ...(relay.user ? { user: relay.user } : {}), ...local(relay.localPort) };
			return { proxy: p.kind === 'socks5' ? { kind: 'socks5', ...common } : { kind: 'http', ...common, ...(relay.tls ? { tls: true } : {}) } };
		}
		return sshInput();
	}

	function sshInput(): Pick<ConnectionInput, 'proxy'> {
		if (!sshActive()) return {};
		const ssh = form.proxy.ssh;
		return {
			proxy: {
				kind: 'ssh',
				host: ssh.host.trim(),
				port: Number(ssh.port),
				user: ssh.user.trim(),
				auth: ssh.auth,
				...(ssh.auth === 'key' && ssh.keyPath.trim() ? { keyPath: ssh.keyPath.trim() } : {}),
				...(ssh.localPort.trim() ? { localPort: Number(ssh.localPort) } : {}),
			},
		};
	}

	function tlsInput(): Pick<ConnectionInput, 'tls'> {
		if (!tlsActive() || !form.tls.mode) return {};
		const support = tlsSupport(form.engine);
		if (!isTlsSupported(support)) return {};
		const { mode, caFile, certFile, keyFile } = form.tls;
		// Files are kept with disable too, so switching back does not lose them.
		return {
			tls: {
				mode,
				...(support.ca && caFile.trim() ? { caFile: caFile.trim() } : {}),
				...(support.clientCert && certFile.trim() ? { certFile: certFile.trim() } : {}),
				...(support.clientCert && keyFile.trim() ? { keyFile: keyFile.trim() } : {}),
			},
		};
	}

	function toInput(): ConnectionInput {
		const base = {
			name: form.name.trim(),
			engine: form.engine,
			categoryId: form.categoryId === NO_CATEGORY ? null : form.categoryId,
			favorite: false,
			database: form.database.trim(),
			user: form.user.trim(),
			...(form.environment ? { environment: form.environment } : {}),
			...(form.readOnly ? { readOnly: true } : {}),
		};
		if (platform.value.kind === 'file') return { ...base, auth: 'none', database: '', user: '', filePath: form.filePath };
		if (form.transport === 'cloud') {
			return { ...base, auth: getCloudProvider(form.cloudProvider).authMethods[0], cloud: cloudFormOf(form.cloudProvider).toTarget(form.cloud[form.cloudProvider], platform.value as ServerPlatform), ...proxyInput() };
		}
		const params = Object.keys(form.params).length > 0 ? { params: { ...form.params } } : {};
		if (proxyActive()) return { ...base, auth: form.auth, user: form.auth === 'none' ? '' : base.user, ...params, ...proxyInput() };
		const host = form.host.trim();
		return { ...base, auth: form.auth, user: form.auth === 'none' ? '' : base.user, ...(host || !hostOptional() ? { host } : {}), port: Number(form.port), ...params, ...hostTunnelInput(), ...tlsInput() };
	}

	/** SSH, proxy and TLS secrets typed in; empty ones are left out, so the stored ones are kept. */
	function secretsFor(input: ConnectionInput): ConnectionSecrets {
		const ssh = input.proxy?.kind === 'ssh' ? input.proxy : undefined;
		const { password, passphrase } = form.proxy.ssh;
		const relay = input.proxy?.kind === 'socks5' || input.proxy?.kind === 'http' ? input.proxy : undefined;
		const typed = Object.entries(form.paramSecrets).filter(([, value]) => value.length > 0);
		const paramSecrets = typed.length ? Object.fromEntries(typed) : undefined;
		return {
			...(relay?.user && form.proxy.relay.password ? { proxyPassword: form.proxy.relay.password } : {}),
			...(ssh?.auth === 'password' && password ? { sshPassword: password } : {}),
			...(ssh?.auth === 'key' && passphrase ? { sshPassphrase: passphrase } : {}),
			...(input.tls?.keyFile && form.tls.keyPassword ? { tlsKeyPassword: form.tls.keyPassword } : {}),
			...(paramSecrets ? { paramSecrets } : {}),
		};
	}

	/** The password to store with the connection, if its login uses one. */
	const passwordFor = (input: ConnectionInput): string | null => (input.auth === 'password' && form.password ? form.password : null);

	provide(CONNECTION_FORM, { form, editing: !!initial, platform, shown, applyUrl });
	return { form, platform, shown, check, toInput, passwordFor, secretsFor, proxyApplies, sshApplies, tlsApplies };
}
