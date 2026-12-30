<script setup lang="ts">
	import { environmentName, environments } from '../../composables/useEnvironments';
	import UiSwitch from '../ui/UiSwitch.vue';
	import { computed, nextTick, onMounted, provide, ref, type Component } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Cloud, Server } from 'lucide-vue-next';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import EngineBadge from '../ui/EngineBadge.vue';
	import CategoryDot from '../ui/CategoryDot.vue';
	import type { CategoryColor } from '../../../shared/ipc';
	import EnvironmentBadge from '../ui/EnvironmentBadge.vue';
	import HostFields from './fields/HostFields.vue';
	import CloudFields from './fields/CloudFields.vue';
	import FileFields from './fields/FileFields.vue';
	import ProxyFields from './fields/ProxyFields.vue';
	import TlsFields from './fields/TlsFields.vue';
	import { getPlatform, PLATFORM_GROUPS, PLATFORMS, transportsOf, type PlatformGroup, type PlatformId, type Transport } from '../../../shared/platforms';
	import { useExplorer } from '../../composables/useExplorer';
	import { createConnectionForm, NO_CATEGORY } from './connectionForm';
	import { LEAVE_FOR_SETTINGS } from '../../composables/useCliTools';
	import { useConfirm } from '../../composables/useConfirm';

	/** `editId`: edit that connection instead of creating a new one. */
	const props = defineProps<{ editId?: string | null }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const { categories, connections, activeCategory, createConnection, updateConnection } = useExplorer();
	const editing = props.editId ? connections.value.find(c => c.id === props.editId) : undefined;

	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	/** Plays the closing animation; UiDialog emits `close` when it is done. */
	const close = (): void => dialog.value?.close();

	// Pre-select the category the explorer is filtered to, if it is a real one.
	const known = (id: string | null | undefined): id is string => !!id && categories.value.some(c => c.id === id);
	const categoryId = editing ? (known(editing.categoryId) ? editing.categoryId : NO_CATEGORY) : known(activeCategory.value) ? activeCategory.value : (categories.value[0]?.id ?? NO_CATEGORY);
	const { form, platform, shown, check, toInput, passwordFor, secretsFor, proxyApplies, sshApplies, tlsApplies } = createConnectionForm({ engine: editing?.engine ?? PLATFORMS[0].id, categoryId, t, initial: editing });

	// A link to Settings → Tools (a missing tunnel CLI) closes the dialog, after asking when something was typed.
	const { confirm } = useConfirm();
	// Taken once the form's own watchers have filled in their defaults.
	let pristine = '';
	onMounted(() => void nextTick(() => (pristine = JSON.stringify(form))));
	provide(LEAVE_FOR_SETTINGS, async () => {
		if (JSON.stringify(form) !== pristine && !(await confirm({ title: t('cliTools.leave.title'), message: t('cliTools.leave.message'), confirmLabel: t('cliTools.leave.confirm'), cancelLabel: t('cliTools.leave.cancel') }))) return false;
		close();
		return true;
	});

	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);

	// ---- recently used platforms: the ones last picked for a new connection, then the most common ones ----
	const RECENT_KEY = 'tystie.recentPlatforms';
	const RECENT_MAX = 4;
	const knownPlatform = (id: unknown): id is PlatformId => typeof id === 'string' && Object.values(PLATFORM_GROUPS).some(ids => (ids as readonly string[]).includes(id));
	function readRecent(): PlatformId[] {
		try {
			const list: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
			return Array.isArray(list) ? list.filter(knownPlatform) : [];
		} catch {
			return [];
		}
	}
	function rememberPlatform(id: PlatformId): void {
		localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter(x => x !== id)].slice(0, RECENT_MAX)));
	}
	const recentPlatforms = computed((): PlatformId[] => {
		const counts = new Map<PlatformId, number>();
		for (const c of connections.value) counts.set(c.engine, (counts.get(c.engine) ?? 0) + 1);
		const common = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
		return [...new Set([...readRecent(), ...common])].filter(knownPlatform).slice(0, RECENT_MAX);
	});

	// Recently used on top, then grouped by kind (relational, analytics, document, key-value), in PLATFORM_GROUPS order.
	const platformOptions = computed(() => [
		...recentPlatforms.value.map(id => ({ value: id, label: getPlatform(id).label, group: t('connectionDialog.platformGroups.recent') })),
		...(Object.entries(PLATFORM_GROUPS) as [PlatformGroup, readonly PlatformId[]][]).flatMap(([group, ids]) => ids.map(id => ({ value: id, label: getPlatform(id).label, group: t(`connectionDialog.platformGroups.${group}`) }))),
	]);
	const categoryOptions = computed(() => [...categories.value.map(c => ({ value: c.id, label: c.name })), { value: NO_CATEGORY, label: t('connectionDialog.noCategory') }]);
	const colorOf = (id: string): CategoryColor | undefined => categories.value.find(c => c.id === id)?.color;
	const environmentOptions = computed(() => [{ value: '', label: t('environment.none') }, ...environments.value.map(e => ({ value: e.id, label: environmentName(e) }))]);

	/** Every transport the app knows; the choice is offered only when the platform has more than one. */
	const TRANSPORTS: { id: Transport; icon: Component; label: string }[] = [
		{ id: 'host', icon: Server, label: 'connectionDialog.viaHost' },
		{ id: 'cloud', icon: Cloud, label: 'connectionDialog.viaCloud' },
	];
	const available = computed(() => transportsOf(platform.value));

	const SECTIONS: Record<Transport, Component> = { host: HostFields, cloud: CloudFields };
	const section = computed(() => (platform.value.kind === 'file' ? FileFields : SECTIONS[form.transport]));

	// ---- tabs: general (name, category, safety), connection (how), proxy (tunnel in front), SSL/TLS ----
	type Tab = 'general' | 'connection' | 'proxy' | 'tls';
	const tabs = computed<Tab[]>(() => (platform.value.kind === 'server' ? ['general', 'connection', 'proxy', 'tls'] : ['general', 'connection']));
	const activeTab = ref<Tab>(editing ? 'connection' : 'general');
	const tabOf = (field: string): Tab => (field === 'name' ? 'general' : field.startsWith('proxy') ? 'proxy' : field.startsWith('tls') ? 'tls' : 'connection');
	/** Tabs holding a field that is wrong (after the first submit). */
	const tabErrors = computed(
		() =>
			new Set(
				[
					'name',
					'host',
					'port',
					'filePath',
					'instance',
					'region',
					'profile',
					'tenantId',
					'proxyContext',
					'proxyNamespace',
					'proxyTarget',
					'proxyPort',
					'proxyLocalPort',
					'proxySshHost',
					'proxySshPort',
					'proxySshUser',
					'proxySshKey',
					'proxySshLocalPort',
					'tlsCertFile',
					'tlsKeyFile',
				]
					.filter(f => shown(f))
					.map(tabOf),
			),
	);

	async function submit(): Promise<void> {
		if (!check()) {
			// Show the first tab with something to fix.
			const first = tabs.value.find(tab => tabErrors.value.has(tab));
			if (first && !tabErrors.value.has(activeTab.value)) activeTab.value = first;
			return;
		}
		if (busy.value) return;
		busy.value = true;
		error.value = null;
		try {
			const input = toInput();
			if (editing) await updateConnection(editing.id, { ...input, favorite: editing.favorite }, passwordFor(input), secretsFor(input));
			else {
				await createConnection(input, passwordFor(input), secretsFor(input));
				rememberPlatform(input.engine);
			}
			close();
		} catch (err) {
			error.value = t('connectionDialog.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': /, '') });
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(editing ? 'connectionDialog.editTitle' : 'connectionDialog.title')" :close-label="t('connectionDialog.close')" @close="emit('close')">
		<form id="connection-form" class="flex min-h-[26rem] flex-col gap-5" novalidate @submit.prevent="submit">
			<div class="-mt-1 flex gap-4 border-b border-zinc-100" role="tablist">
				<button
					v-for="tab in tabs"
					:key="tab"
					type="button"
					role="tab"
					class="relative -mb-px flex h-8 items-center gap-1.5 border-b-2 text-[13px] font-medium transition-colors"
					:class="activeTab === tab ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'"
					:aria-selected="activeTab === tab"
					@click="activeTab = tab"
				>
					{{ t(`connectionDialog.tabs.${tab}`) }}
					<span v-if="tabErrors.has(tab)" class="size-1.5 rounded-full bg-rose-500" />
					<span v-else-if="tab === 'proxy' && ((form.proxy.kind === 'kubectl' && proxyApplies) || (form.proxy.kind !== 'none' && form.proxy.kind !== 'kubectl' && sshApplies))" class="size-1.5 rounded-full bg-zinc-400" />
					<span v-else-if="tab === 'tls' && tlsApplies && form.tls.mode" class="size-1.5 rounded-full bg-zinc-400" />
				</button>
			</div>

			<div v-show="activeTab === 'general'" class="flex flex-col gap-5">
				<div>
					<span class="field-label">{{ t('connectionDialog.engine') }}</span>
					<UiSelect v-model="form.engine" :options="platformOptions" :label="t('connectionDialog.engine')" block searchable>
						<template #option="{ option }">
							<EngineBadge :engine="option.value" />
							<span class="truncate">{{ option.label }}</span>
						</template>
					</UiSelect>
				</div>

				<div class="grid grid-cols-[1fr_13rem] gap-3">
					<label class="block">
						<span class="field-label">{{ t('connectionDialog.name') }}</span>
						<input v-model="form.name" class="field-input" maxlength="100" :placeholder="t('connectionDialog.namePlaceholder')" :aria-invalid="!!shown('name')" autofocus />
						<p v-if="shown('name')" class="field-error">{{ shown('name') }}</p>
					</label>
					<div>
						<span class="field-label">{{ t('connectionDialog.category') }}</span>
						<UiSelect v-model="form.categoryId" :options="categoryOptions" :label="t('connectionDialog.category')" block>
							<template #option="{ option }">
								<CategoryDot :color="colorOf(option.value)" />
								<span class="truncate">{{ option.label }}</span>
							</template>
						</UiSelect>
					</div>
				</div>

				<div class="grid grid-cols-[13rem_1fr] items-end gap-3">
					<div>
						<span class="field-label">{{ t('connectionDialog.environment') }}</span>
						<UiSelect v-model="form.environment" :options="environmentOptions" :label="t('connectionDialog.environment')" block>
							<template #option="{ option }">
								<EnvironmentBadge v-if="option.value" :environment="option.value" />
								<span v-else class="truncate">{{ option.label }}</span>
							</template>
						</UiSelect>
					</div>
					<div class="min-w-0">
						<span class="field-label">{{ t('connectionDialog.readOnly') }}</span>
						<label class="flex h-9 cursor-pointer items-center gap-3 rounded-lg border border-zinc-200 px-3 transition-colors hover:bg-zinc-50" :class="form.readOnly ? 'border-zinc-300 bg-zinc-50' : ''">
							<span class="min-w-0 flex-1 truncate text-xs" :class="form.readOnly ? 'text-zinc-700' : 'text-zinc-500'">{{ t('connectionDialog.readOnlyHint') }}</span>
							<UiSwitch v-model="form.readOnly" :label="t('connectionDialog.readOnly')" />
						</label>
					</div>
				</div>
			</div>

			<div v-show="activeTab === 'connection'" class="flex flex-col gap-5">
				<div v-if="platform.kind === 'server' && available.length > 1">
					<span class="field-label">{{ t('connectionDialog.connectVia') }}</span>
					<div class="grid h-9 gap-1 rounded-lg border border-zinc-200 bg-zinc-50 p-0.5" :style="{ gridTemplateColumns: `repeat(${TRANSPORTS.length}, 1fr)` }">
						<button v-for="transport in TRANSPORTS" :key="transport.id" type="button" class="via" :class="{ active: form.transport === transport.id }" @click="form.transport = transport.id">
							<component :is="transport.icon" class="size-3.5" /> {{ t(transport.label) }}
						</button>
					</div>
				</div>

				<component :is="section" />
			</div>

			<div v-if="activeTab === 'proxy'" class="flex flex-col gap-5">
				<ProxyFields v-if="proxyApplies" />
				<p v-else class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">
					{{ platform.kind === 'file' ? t('connectionDialog.proxy.notForFiles') : t('connectionDialog.proxy.notForRoute') }}
				</p>
			</div>

			<div v-if="activeTab === 'tls'" class="flex flex-col gap-5">
				<TlsFields v-if="form.transport === 'host'" />
				<p v-else class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">{{ t('connectionDialog.tls.why.cloud') }}</p>
			</div>

			<p v-if="error" class="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{{ error }}</p>
		</form>

		<template #footer>
			<span class="mr-auto" />
			<button type="button" class="btn-secondary" @click="close">{{ t('connectionDialog.cancel') }}</button>
			<button type="submit" form="connection-form" class="btn-primary" :disabled="busy">{{ editing ? t(busy ? 'connectionDialog.saving' : 'connectionDialog.save') : t(busy ? 'connectionDialog.creating' : 'connectionDialog.create') }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.via {
		@apply flex h-full items-center justify-center gap-2 rounded-md font-medium text-zinc-500 hover:text-zinc-800 disabled:pointer-events-none disabled:opacity-40;
	}
	.via.active {
		@apply bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200;
	}
</style>
