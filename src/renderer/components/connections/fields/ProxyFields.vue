<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw, RotateCw } from 'lucide-vue-next';
	import { GCP_INSTANCE_PATTERN } from '../../../../shared/platforms';
	import { KUBE_TARGET_KINDS, type KubeProxyLookup, type KubeProxyRoute, type KubeSecretInfo, type KubeSelection, type KubeTarget, type KubeTargetKind } from '../../../../shared/ipc';
	import { KUBE_SELECTOR_PATTERN, RELAY_DEFAULT_PORTS } from '../../../../shared/proxies';
	import UiSelect from '../../ui/UiSelect.vue';
	import { useConnectionForm, type ProxyKind } from '../formContext';
	import { sshUnsupported } from '../../../../shared/connectionSecurity';
	import SshFields from './SshFields.vue';
	import SsmFields from './SsmFields.vue';
	import IapFields from './IapFields.vue';
	import RelayFields from './RelayFields.vue';
	import MissingToolsNote from '../../settings/MissingToolsNote.vue';
	import { missingToolIn, PROXY_TOOLS } from '../../../../shared/cliTools';
	import { useCliTools } from '../../../composables/useCliTools';

	/**
	 * Proxy in front of a connection: `kubectl port-forward` to something in a cluster. For host
	 * connections context, namespace, target and port are picked from the cluster; for Cloud SQL the
	 * Cloud SQL proxy serving the instance is found (or pinned), in one fixed context or in all of them.
	 */
	const { t } = useI18n();
	const { form, shown, platform } = useConnectionForm();
	const proxy = form.proxy;
	const cloudSql = computed(() => form.transport === 'cloud');
	const clean = (err: unknown): string => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

	/** Why the SSH tunnel is not offered here, if it is not. */
	const sshWhy = computed(() => (cloudSql.value ? 'cloud' : sshUnsupported(form.engine)));
	// Which tunnel CLIs are there: marked, never blocking (saving stays allowed).
	const cli = useCliTools();
	void cli.refresh();
	const missingText = (value: string): string => {
		const missing = cli.missingOf(PROXY_TOOLS[value]);
		return missing.length ? t('cliTools.missing', { tools: missing.join(t('cliTools.and')) }, missing.length) : '';
	};
	const kindOptions = computed(() => {
		const unavailable = sshWhy.value ? t('connectionDialog.ssh.notSupported') : '';
		const tunnel = t('transports.groups.tunnel');
		const cloud = t('transports.groups.cloud');
		const relay = t('transports.groups.relay');
		return [
			{ value: 'none' as const, label: t('connectionDialog.proxy.none') },
			{ value: 'ssh' as const, label: t('connectionDialog.proxy.ssh'), detail: unavailable, group: tunnel },
			{ value: 'kubectl' as const, label: t('connectionDialog.proxy.kubectl'), detail: missingText('kubectl'), group: tunnel },
			{ value: 'ssm' as const, label: t('transports.kinds.ssm'), detail: unavailable || missingText('ssm'), group: cloud },
			{ value: 'iap' as const, label: t('transports.kinds.iap'), detail: unavailable || missingText('iap'), group: cloud },
			{ value: 'socks5' as const, label: t('transports.kinds.socks5'), detail: unavailable, group: relay },
			{ value: 'http' as const, label: t('transports.kinds.http'), detail: unavailable, group: relay },
		];
	});
	const kind = computed<ProxyKind>({
		get: () => proxy.kind,
		set: value => {
			// The usual port of a relay proxy, while none is typed in (or the other kind's is still there).
			if ((value === 'socks5' || value === 'http') && (!proxy.relay.port || Object.values(RELAY_DEFAULT_PORTS).map(String).includes(proxy.relay.port))) proxy.relay.port = String(RELAY_DEFAULT_PORTS[value]);
			proxy.kind = value;
		},
	});
	/** Tools the chosen tunnel needs and that are missing (not for SSM / IAP where they do not apply anyway). */
	const missingTools = computed(() => (sshWhy.value && proxy.kind !== 'kubectl' ? [] : cli.missingOf(PROXY_TOOLS[proxy.kind])));
	/** SSM, IAP, SOCKS5 or HTTP: forwards to the host and port of the Connection tab, like SSH. */
	const hostTunnel = computed(() => proxy.kind === 'ssm' || proxy.kind === 'iap' || proxy.kind === 'socks5' || proxy.kind === 'http');
	/** kubectl port-forward is the chosen proxy. */
	const kubectl = computed(() => proxy.kind === 'kubectl');

	// ---- host connections: browse contexts → namespaces → targets ----
	const contexts = ref<string[]>([]);
	const namespaces = ref<string[]>([]);
	const targets = ref<KubeTarget[]>([]);
	const loading = ref<'' | 'contexts' | 'namespaces' | 'targets'>('');
	const error = ref<string>('');
	async function load<T>(what: typeof loading.value, run: () => Promise<T>, done: (value: T) => void): Promise<void> {
		loading.value = what;
		error.value = '';
		try {
			done(await run());
		} catch (err) {
			error.value = clean(err);
		} finally {
			loading.value = '';
		}
	}
	const loadContexts = (): Promise<void> =>
		load(
			'contexts',
			() => window.api.cloud.kubeContexts(),
			list => (contexts.value = list),
		);
	watch(
		() => kubectl.value,
		on => on && !contexts.value.length && void loadContexts(),
		{ immediate: true },
	);
	watch(
		() => [kubectl.value, cloudSql.value, proxy.context] as const,
		([on, cloud, context]) => {
			namespaces.value = [];
			if (on && !cloud && context)
				void load(
					'namespaces',
					() => window.api.cloud.kubeNamespaces(context),
					list => {
						namespaces.value = list.names;
						// The namespace the context is set to, so the usual case needs no pick.
						if (!proxy.namespace && list.preferred) proxy.namespace = list.preferred;
					},
				);
		},
		{ immediate: true },
	);
	watch(
		() => [kubectl.value, cloudSql.value, proxy.context, proxy.namespace] as const,
		([on, cloud, context, namespace]) => {
			targets.value = [];
			if (on && !cloud && context && namespace)
				void load(
					'targets',
					() => window.api.cloud.kubeTargets(context, namespace),
					list => (targets.value = list),
				);
		},
		{ immediate: true },
	);
	/** Keeps a stored value visible even when the cluster does not list it (any more). */
	const withCurrent = (values: string[], current: string): string[] => (current && !values.includes(current) ? [current, ...values] : values);
	const contextOptions = computed(() => {
		const options = withCurrent(contexts.value, proxy.context).map(v => ({ value: v, label: v }));
		// Cloud SQL can leave the context open: the proxy is then searched for in every context.
		return cloudSql.value ? [{ value: '', label: t('connectionDialog.proxy.allContexts') }, ...options] : options;
	});
	const namespaceOptions = computed(() => withCurrent(namespaces.value, proxy.namespace).map(v => ({ value: v, label: v })));
	/** The resource type: from the chosen target, or what was picked before choosing one. */
	const pickedKind = ref<KubeTargetKind>('service');
	const kindOf = (target: string): KubeTargetKind | null => ((KUBE_TARGET_KINDS as readonly string[]).find(k => target.startsWith(`${k}/`)) as KubeTargetKind | undefined) ?? null;
	/** A resource type, or `selector`: a pod found by a label selector each time the tunnel opens. */
	const bySelector = computed(() => proxy.targetMode === 'selector');
	const resourceKind = computed<KubeTargetKind | 'selector'>({
		get: () => (bySelector.value ? 'selector' : (kindOf(proxy.target) ?? pickedKind.value)),
		set: kind => {
			if (kind === 'selector') return void (proxy.targetMode = 'selector');
			proxy.targetMode = 'name';
			pickedKind.value = kind;
			if (proxy.target && kindOf(proxy.target) !== kind) proxy.target = '';
		},
	});
	const resourceKindOptions = computed(() => [
		...KUBE_TARGET_KINDS.map(k => ({ value: k as KubeTargetKind | 'selector', label: t(`connectionDialog.proxy.kinds.${k}`), detail: targets.value.length ? String(targets.value.filter(x => kindOf(x.target) === k).length) : '' })),
		{ value: 'selector' as const, label: t('transports.kube.selector'), detail: t('transports.kube.selectorPlaceholder') },
	]);
	const portList = (x: KubeTarget): string => x.ports.map(p => (p.name ? `${p.port} ${p.name}` : String(p.port))).join(', ');
	const targetOptions = computed(() => {
		const options = targets.value
			.filter(x => kindOf(x.target) === resourceKind.value)
			.map(x => ({ value: x.target, label: x.target.slice(x.target.indexOf('/') + 1), detail: [x.ready ? t('connectionDialog.proxy.ready', { n: x.ready }) : '', portList(x)].filter(Boolean).join(' · ') }));
		return proxy.target && !options.some(o => o.value === proxy.target) ? [{ value: proxy.target, label: proxy.target.slice(proxy.target.indexOf('/') + 1), detail: '' }, ...options] : options;
	});
	// ---- label selector: which pods it matches right now ----
	const selection = ref<KubeSelection | null>(null);
	const selectionError = ref<string>('');
	let selectTimer: ReturnType<typeof setTimeout> | undefined;
	watch(
		() => [kubectl.value && !cloudSql.value && bySelector.value, proxy.context, proxy.namespace, proxy.selector.trim()] as const,
		([on, context, namespace, selector]) => {
			clearTimeout(selectTimer);
			selection.value = null;
			selectionError.value = '';
			if (!on || !context || !namespace || !KUBE_SELECTOR_PATTERN.test(selector)) return;
			selectTimer = setTimeout(() => {
				window.api.cloud.kubeSelect(context, namespace, selector).then(
					result => {
						if (proxy.selector.trim() !== selector) return;
						selection.value = result;
						// The port the matched pods declare, when none is set yet.
						const ports = targets.value.find(x => x.target === `pod/${result.pods[0]?.name}`)?.ports ?? [];
						const usual = Number(form.port);
						if (!proxy.port && ports.length) proxy.port = String(ports.some(p => p.port === usual) ? usual : ports[0].port);
					},
					err => (selectionError.value = clean(err)),
				);
			}, 400);
		},
		{ immediate: true },
	);
	const selectionText = computed(() => {
		const pods = selection.value?.pods;
		if (!pods) return '';
		return pods.length ? t('transports.kube.matching', { ready: pods.filter(p => p.ready).length, n: pods.length }) : t('transports.kube.noMatch');
	});

	// ---- login from a Secret of the namespace (names and keys only) ----
	const secrets = ref<KubeSecretInfo[]>([]);
	const secretsError = ref<string>('');
	watch(
		() => [kubectl.value, cloudSql.value, proxy.context, proxy.namespace] as const,
		([on, cloud, context, namespace]) => {
			secrets.value = [];
			secretsError.value = '';
			if (on && !cloud && context && namespace)
				window.api.cloud.kubeSecrets(context, namespace).then(
					list => {
						if (proxy.context === context && proxy.namespace === namespace) secrets.value = list;
					},
					err => (secretsError.value = clean(err)),
				);
		},
		{ immediate: true },
	);
	const secretOptions = computed(() => {
		const options = [{ value: '', label: t('transports.kube.secretNone'), detail: '' }, ...secrets.value.map(s => ({ value: s.name, label: s.name, detail: String(s.keys.length) }))];
		return proxy.secretName && !secrets.value.some(s => s.name === proxy.secretName) ? [...options, { value: proxy.secretName, label: proxy.secretName, detail: '' }] : options;
	});
	const secretKeysOf = computed(() => secrets.value.find(s => s.name === proxy.secretName)?.keys ?? []);
	const keyOptions = (current: string, none?: string): { value: string; label: string }[] => {
		const keys = withCurrent(secretKeysOf.value, current).map(k => ({ value: k, label: k }));
		return none !== undefined ? [{ value: '', label: none }, ...keys] : keys;
	};
	function pickSecret(name: string): void {
		if (name === proxy.secretName) return;
		proxy.secretName = name;
		const keys = secrets.value.find(s => s.name === name)?.keys ?? [];
		// The usual key names, so the common case needs no further pick.
		proxy.secretPasswordKey = name ? (keys.find(k => /^(password|postgres-password|mysql-root-password|pass)$/i.test(k)) ?? keys.find(k => /pass/i.test(k)) ?? '') : '';
		proxy.secretUserKey = name ? (keys.find(k => /^(user|username|postgres-user|db-user)$/i.test(k)) ?? '') : '';
	}

	const chosen = computed(() => (bySelector.value ? (targets.value.find(x => x.target === `pod/${selection.value?.pods[0]?.name}`) ?? null) : (targets.value.find(x => x.target === proxy.target) ?? null)));
	/** Nothing to forward to: a deployment or pod without a ready pod. */
	const notReady = computed(() => !!chosen.value?.ready && chosen.value.ready.startsWith('0/'));

	// When kubectl answered, start on a type that has something to pick.
	watch(targets, list => {
		if (proxy.target || !list.length || list.some(x => kindOf(x.target) === pickedKind.value)) return;
		pickedKind.value = KUBE_TARGET_KINDS.find(k => list.some(x => kindOf(x.target) === k)) ?? pickedKind.value;
	});

	function pickContext(value: string): void {
		if (value === proxy.context) return;
		proxy.context = value;
		proxy.namespace = '';
		proxy.target = '';
		if (cloudSql.value) proxy.port = '';
	}
	function pickNamespace(value: string): void {
		if (value === proxy.namespace) return;
		proxy.namespace = value;
		proxy.target = '';
	}
	function pickTarget(value: string): void {
		proxy.target = value;
		// The target's own port, when it declares exactly one (or the database's usual one among several).
		const ports = (targets.value.find(x => x.target === value)?.ports ?? []).map(p => p.port);
		const usual = Number(form.port);
		if (ports.length) proxy.port = String(ports.includes(usual) ? usual : ports[0]);
	}

	// ---- Cloud SQL: the Cloud SQL proxies serving the instance ----
	const lookup = ref<KubeProxyLookup | null>(null);
	async function findProxies(refresh: boolean = false): Promise<void> {
		const instance = form.cloud.gcp.instance.trim();
		if (!kubectl.value || !cloudSql.value || !GCP_INSTANCE_PATTERN.test(instance)) return;
		await load(
			'targets',
			() => window.api.cloud.kubeProxies(instance, refresh, proxy.context || undefined),
			result => (lookup.value = result),
		);
	}
	watch(
		() => [kubectl.value, cloudSql.value, form.cloud.gcp.instance, proxy.context],
		() => void findProxies(),
		{ immediate: true },
	);
	const routeKey = (r: Pick<KubeProxyRoute, 'context' | 'namespace' | 'deployment'>): string => `${r.context}/${r.namespace}/deployment/${r.deployment}`;
	const pinned = computed(() => (proxy.target ? `${proxy.context}/${proxy.namespace}/${proxy.target}` : ''));
	/** GKE contexts are `gke_<project>_<location>_<cluster>`: show project and cluster, plus the namespace if it differs. */
	function whereIs(route: KubeProxyRoute): string {
		const gke = /^gke_([^_]+)_[^_]+_(.+)$/.exec(route.context);
		const cluster = gke ? `${gke[1]} · ${gke[2]}` : route.context;
		return route.namespace === route.deployment ? cluster : `${cluster} · ${route.namespace}`;
	}
	const cloudSqlOptions = computed(() => {
		const routes = lookup.value?.routes ?? [];
		const options = [{ value: '', label: t('connectionDialog.proxy.auto'), detail: '' }, ...routes.map(r => ({ value: routeKey(r), label: r.deployment, detail: whereIs(r) }))];
		if (pinned.value && !routes.some(r => routeKey(r) === pinned.value)) options.push({ value: pinned.value, label: proxy.target, detail: proxy.context });
		return options;
	});
	function pickCloudSqlProxy(value: string): void {
		const route = lookup.value?.routes.find(r => routeKey(r) === value);
		// Back to automatic: a fixed context stays, the proxy is then searched for only there.
		if (!value) Object.assign(proxy, { namespace: '', target: '', port: '' });
		else if (route) Object.assign(proxy, { context: route.context, namespace: route.namespace, target: `deployment/${route.deployment}`, port: String(route.targetPort) });
	}
</script>

<template>
	<div class="grid grid-cols-2 gap-3">
		<div>
			<span class="field-label">{{ t('connectionDialog.proxy.title') }}</span>
			<UiSelect v-model="kind" :options="kindOptions" :label="t('connectionDialog.proxy.title')" block />
		</div>
		<div v-if="kubectl">
			<span class="field-label flex items-center justify-between">
				{{ t('connectionDialog.proxy.context') }}
				<button type="button" class="text-zinc-400 transition-colors hover:text-zinc-700 disabled:opacity-40" :title="t('connectionDialog.proxy.refresh')" :disabled="!!loading" @click="loadContexts">
					<RefreshCw class="size-3" :class="{ 'animate-spin': loading === 'contexts' }" />
				</button>
			</span>
			<UiSelect
				:model-value="proxy.context"
				:options="contextOptions"
				searchable
				:label="t('connectionDialog.proxy.context')"
				:placeholder="loading === 'contexts' ? '…' : t('connectionDialog.proxy.choose')"
				block
				@update:model-value="pickContext"
			/>
			<p v-if="shown('proxyContext')" class="field-error">{{ shown('proxyContext') }}</p>
		</div>
	</div>
	<MissingToolsNote :tools="missingTools" :hint="t('cliTools.saveAnyway', missingTools.length)" />
	<div v-if="kubectl && cloudSql" class="grid grid-cols-2 gap-3">
		<div>
			<span class="field-label flex items-center justify-between">
				{{ t('connectionDialog.proxy.cloudSql') }}
				<button type="button" class="text-zinc-400 transition-colors hover:text-zinc-700 disabled:opacity-40" :title="t('connectionDialog.proxy.refresh')" :disabled="!!loading" @click="findProxies(true)">
					<RefreshCw class="size-3" :class="{ 'animate-spin': loading === 'targets' }" />
				</button>
			</span>
			<UiSelect :model-value="pinned" :options="cloudSqlOptions" searchable :label="t('connectionDialog.proxy.cloudSql')" block @update:model-value="pickCloudSqlProxy" />
		</div>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.proxy.localPort') }}</span>
			<input v-model="proxy.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxyLocalPort')" />
			<p v-if="shown('proxyLocalPort')" class="field-error">{{ shown('proxyLocalPort') }}</p>
		</label>
	</div>
	<template v-if="kubectl && !cloudSql">
		<div class="grid grid-cols-2 gap-3">
			<div>
				<span class="field-label">{{ t('connectionDialog.proxy.namespace') }}</span>
				<UiSelect
					:model-value="proxy.namespace"
					:options="namespaceOptions"
					searchable
					:label="t('connectionDialog.proxy.namespace')"
					:placeholder="loading === 'namespaces' ? '…' : t('connectionDialog.proxy.choose')"
					block
					@update:model-value="pickNamespace"
				/>
				<p v-if="shown('proxyNamespace')" class="field-error">{{ shown('proxyNamespace') }}</p>
			</div>
			<div>
				<span class="field-label">{{ t('connectionDialog.proxy.resourceKind') }}</span>
				<UiSelect v-model="resourceKind" :options="resourceKindOptions" :label="t('connectionDialog.proxy.resourceKind')" block />
			</div>
		</div>
		<div class="grid grid-cols-[1fr_6rem_7rem] gap-3">
			<label v-if="bySelector" class="block min-w-0">
				<span class="field-label">{{ t('transports.kube.selector') }}</span>
				<input v-model="proxy.selector" class="field-input font-mono text-xs" spellcheck="false" autocomplete="off" :placeholder="t('transports.kube.selectorPlaceholder')" :aria-invalid="!!shown('proxySelector')" />
				<p v-if="shown('proxySelector')" class="field-error">{{ shown('proxySelector') }}</p>
				<p v-else-if="selectionError" class="field-error" data-selectable>{{ selectionError }}</p>
				<p v-else-if="selectionText" class="mt-1 text-xs" :class="selection?.pods.some(p => p.ready) ? 'text-zinc-500' : 'text-amber-700'">{{ selectionText }}</p>
			</label>
			<div v-else class="min-w-0">
				<span class="field-label">{{ t('connectionDialog.proxy.target') }}</span>
				<UiSelect
					:model-value="proxy.target"
					:options="targetOptions"
					searchable
					:label="t('connectionDialog.proxy.target')"
					:placeholder="loading === 'targets' ? '…' : targetOptions.length || !proxy.namespace ? t('connectionDialog.proxy.choose') : t('connectionDialog.proxy.noneOfKind')"
					block
					@update:model-value="pickTarget"
				/>
				<p v-if="shown('proxyTarget')" class="field-error">{{ shown('proxyTarget') }}</p>
				<p v-else-if="notReady" class="mt-1 text-xs text-amber-700">{{ t('connectionDialog.proxy.notReady') }}</p>
			</div>
			<label class="block">
				<span class="field-label">{{ t('connectionDialog.proxy.remotePort') }}</span>
				<input v-model="proxy.port" class="field-input tabular-nums" inputmode="numeric" :aria-invalid="!!shown('proxyPort')" />
				<p v-if="shown('proxyPort')" class="field-error">{{ shown('proxyPort') }}</p>
			</label>
			<label class="block">
				<span class="field-label">{{ t('connectionDialog.proxy.localPort') }}</span>
				<input v-model="proxy.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxyLocalPort')" />
				<p v-if="shown('proxyLocalPort')" class="field-error">{{ shown('proxyLocalPort') }}</p>
			</label>
		</div>
		<!-- Ports the resource declares, when there is a choice: one click instead of typing. -->
		<div v-if="chosen && chosen.ports.length > 1" class="-mt-1 flex flex-wrap items-center gap-1.5 text-xs text-zinc-500">
			{{ t('connectionDialog.proxy.declaredPorts') }}
			<button
				v-for="p in chosen.ports"
				:key="p.port"
				type="button"
				class="rounded-md border px-1.5 py-0.5 font-mono tabular-nums transition-colors"
				:class="String(p.port) === proxy.port ? 'border-zinc-400 bg-zinc-100 text-zinc-800' : 'border-zinc-200 hover:border-zinc-300 hover:text-zinc-700'"
				@click="proxy.port = String(p.port)"
			>
				{{ p.port }}<span v-if="p.name" class="text-zinc-400"> {{ p.name }}</span>
			</button>
		</div>
		<div class="grid grid-cols-2 gap-3">
			<div class="min-w-0">
				<span class="field-label">{{ t('transports.kube.secret') }}</span>
				<UiSelect :model-value="proxy.secretName" :options="secretOptions" searchable :label="t('transports.kube.secret')" block @update:model-value="pickSecret" />
				<p v-if="shown('proxySecret')" class="field-error">{{ shown('proxySecret') }}</p>
				<p v-else-if="secretsError" class="field-error" data-selectable>{{ secretsError }}</p>
			</div>
			<div v-if="proxy.secretName" class="min-w-0">
				<span class="field-label">{{ t('transports.kube.passwordKey') }}</span>
				<UiSelect v-model="proxy.secretPasswordKey" :options="keyOptions(proxy.secretPasswordKey)" :label="t('transports.kube.passwordKey')" :placeholder="t('connectionDialog.proxy.choose')" block />
				<p v-if="shown('proxySecretPasswordKey')" class="field-error">{{ shown('proxySecretPasswordKey') }}</p>
			</div>
		</div>
		<div v-if="proxy.secretName" class="grid grid-cols-2 gap-3">
			<div class="min-w-0">
				<span class="field-label">{{ t('transports.kube.userKey') }}</span>
				<UiSelect v-model="proxy.secretUserKey" :options="keyOptions(proxy.secretUserKey, t('transports.kube.userKeyNone'))" :label="t('transports.kube.userKey')" block />
				<p v-if="shown('proxySecretUserKey')" class="field-error">{{ shown('proxySecretUserKey') }}</p>
			</div>
		</div>
		<p v-if="bySelector || proxy.secretName" class="-mt-1 flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
			<span v-if="bySelector">{{ t('transports.kube.selectorHint') }}</span>
			<span v-if="proxy.secretName">{{ t('transports.kube.secretHint') }}</span>
		</p>
	</template>
	<template v-if="proxy.kind === 'ssh'">
		<p v-if="sshWhy" class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">{{ t(`connectionDialog.ssh.why.${sshWhy}`, { platform: platform.label }) }}</p>
		<SshFields v-else />
	</template>
	<template v-else-if="hostTunnel">
		<p v-if="sshWhy" class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">{{ t(`transports.why.${sshWhy}`, { platform: platform.label }) }}</p>
		<SsmFields v-else-if="proxy.kind === 'ssm'" />
		<IapFields v-else-if="proxy.kind === 'iap'" />
		<RelayFields v-else-if="proxy.kind === 'socks5' || proxy.kind === 'http'" :kind="proxy.kind" />
	</template>
	<p v-if="kubectl" class="flex items-start gap-2 text-xs leading-relaxed text-zinc-500">
		<RotateCw class="mt-0.5 size-3.5 shrink-0" />
		{{ t('connectionDialog.proxy.keepAlive') }}
	</p>
	<p v-if="kubectl && error && !missingTools.includes(missingToolIn(error)!)" class="field-error -mt-2" data-selectable>{{ error }}</p>
</template>
