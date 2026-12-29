<script setup lang="ts">
	import { computed, onMounted, reactive } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Cloud, Copy, Loader2, RotateCw, Search } from 'lucide-vue-next';
	import { ALL_REGIONS, CLOUD_IMPORT_PROVIDERS, CLOUD_SCAN_MAX_SCOPES, type CloudImportProvider, type CloudImportStatus, type ImportSource } from '../../../shared/importers';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import MissingToolsNote from '../settings/MissingToolsNote.vue';
	import { IMPORT_TOOLS } from '../../../shared/cliTools';

	/**
	 * Step 2 of the import for the cloud: one box per provider with whether its CLI is there and signed
	 * in, and where to search (project, profile and region, subscription). A search hands its result to
	 * the dialog's last step.
	 */
	const emit = defineEmits<{ found: [source: ImportSource] }>();
	const { t } = useI18n();

	const PROVIDERS: Record<CloudImportProvider, { name: string; cli: string; services: string }> = {
		gcp: { name: 'Google Cloud', cli: 'gcloud', services: 'Cloud SQL, AlloyDB, Memorystore, BigQuery, Cloud Storage' },
		aws: { name: 'AWS', cli: 'aws', services: 'RDS, Aurora, DocumentDB, ElastiCache, S3, Amazon MQ' },
		azure: { name: 'Azure', cli: 'az', services: 'PostgreSQL, MySQL, Azure SQL, Cosmos DB, Redis, Blob Storage' },
	};
	/** GCP: every project at once. */
	const ALL = '*';

	interface Box {
		status: CloudImportStatus | null;
		scope: string;
		region: string;
		busy: boolean;
		error: string;
	}
	const boxes = reactive<Record<CloudImportProvider, Box>>({
		gcp: { status: null, scope: '', region: '', busy: false, error: '' },
		aws: { status: null, scope: '', region: '', busy: false, error: '' },
		azure: { status: null, scope: '', region: '', busy: false, error: '' },
	});

	async function check(provider: CloudImportProvider): Promise<void> {
		const box = boxes[provider];
		box.status = null;
		box.error = '';
		try {
			const status = await window.api.imports.cloudStatus(provider);
			box.status = status;
			box.scope = status.defaultScope ?? status.scopes[0]?.id ?? '';
			box.region = status.defaultRegion ?? '';
		} catch (err) {
			box.status = { provider, state: 'error', scopes: [], message: cleanError(err) };
		}
	}
	onMounted(() => CLOUD_IMPORT_PROVIDERS.forEach(p => void check(p)));
	// Ready ones first: they are what can be used.
	const order = computed(() => [...CLOUD_IMPORT_PROVIDERS].sort((a, b) => Number(boxes[b].status?.state === 'ready') - Number(boxes[a].status?.state === 'ready')));

	const scopeOptions = (provider: CloudImportProvider): { value: string; label: string }[] => {
		const scopes = boxes[provider].status?.scopes ?? [];
		const list = scopes.map(s => ({ value: s.id, label: s.label === s.id ? s.id : `${s.label} · ${s.id}` }));
		return provider === 'gcp' && scopes.length > 1 && scopes.length <= CLOUD_SCAN_MAX_SCOPES ? [{ value: ALL, label: t('import.cloud.allProjects', { n: scopes.length }) }, ...list] : list;
	};
	const regionOptions = (provider: CloudImportProvider): { value: string; label: string }[] => {
		const regions = boxes[provider].status?.regions ?? [];
		return [...(regions.length > 1 ? [{ value: ALL_REGIONS, label: t('import.cloud.allRegions', { n: regions.length }) }] : []), ...regions.map(r => ({ value: r, label: r }))];
	};
	const scopeLabel = (provider: CloudImportProvider): string => t(provider === 'gcp' ? 'import.cloud.project' : provider === 'aws' ? 'import.cloud.profile' : 'import.cloud.subscription');

	async function search(provider: CloudImportProvider): Promise<void> {
		const box = boxes[provider];
		if (box.busy) return;
		box.busy = true;
		box.error = '';
		try {
			const scopes = provider === 'gcp' && box.scope === ALL ? (box.status?.scopes ?? []).map(s => s.id) : [box.scope];
			emit('found', await window.api.imports.cloudScan({ provider, scopes, ...(provider === 'aws' ? { region: box.region } : {}) }));
		} catch (err) {
			box.error = cleanError(err);
		} finally {
			box.busy = false;
		}
	}
	async function copy(command: string): Promise<void> {
		await navigator.clipboard.writeText(command);
		showToast(t('import.cloud.copied'), 'success', 2000);
	}
</script>

<template>
	<div class="flex flex-col gap-2">
		<div v-for="provider in order" :key="provider" class="provider" :data-state="boxes[provider].status?.state ?? 'checking'">
			<div class="flex items-center gap-3">
				<span class="grid size-9 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-600"><Cloud class="size-4.5" /></span>
				<span class="min-w-0 flex-1">
					<span class="block text-[13px] font-medium text-zinc-900">{{ PROVIDERS[provider].name }}</span>
					<span class="block truncate text-xs text-zinc-500">
						<template v-if="!boxes[provider].status"><Loader2 class="mr-1 inline size-3 animate-spin align-[-2px]" />{{ t('import.cloud.checking', { cli: PROVIDERS[provider].cli }) }}</template>
						<template v-else-if="boxes[provider].status!.state === 'ready'">{{ t('import.cloud.signedIn', { account: boxes[provider].status!.account ?? '' }) }}</template>
						<template v-else-if="boxes[provider].status!.state === 'missing'">{{ t('import.cloud.missing', { cli: PROVIDERS[provider].cli }) }}</template>
						<template v-else-if="boxes[provider].status!.state === 'loggedOut'">{{ t('import.cloud.loggedOut') }}</template>
						<template v-else>{{ boxes[provider].status!.message }}</template>
					</span>
				</span>
				<span class="hidden shrink-0 text-[11px] text-zinc-400 sm:block">{{ PROVIDERS[provider].services }}</span>
				<button v-if="boxes[provider].status && boxes[provider].status!.state !== 'ready'" type="button" class="icon-button" :title="t('import.cloud.retry')" @click="check(provider)"><RotateCw class="size-3.5" /></button>
			</div>

			<!-- Signed out (or failing): the command that fixes it, to copy into a terminal. -->
			<div v-if="boxes[provider].status && ['loggedOut', 'error'].includes(boxes[provider].status!.state) && boxes[provider].status!.command" class="mt-2.5 ml-12 flex items-center gap-1.5">
				<code class="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 font-mono text-[11px] text-zinc-700">{{ boxes[provider].status!.command }}</code>
				<button type="button" class="icon-button" :title="t('import.cloud.copy')" @click="copy(boxes[provider].status!.command!)"><Copy class="size-3.5" /></button>
			</div>

			<!-- No CLI: nothing works here without it. How to install it, or where to set its path. -->
			<MissingToolsNote v-if="boxes[provider].status?.state === 'missing'" class="mt-2.5 ml-12" :tools="[IMPORT_TOOLS[provider]]" bare />

			<!-- Ready: where to search. -->
			<div v-if="boxes[provider].status?.state === 'ready'" class="mt-2.5 ml-12 flex flex-wrap items-center gap-2">
				<div class="w-64">
					<UiSelect v-model="boxes[provider].scope" block searchable :label="scopeLabel(provider)" :options="scopeOptions(provider)" />
				</div>
				<div v-if="provider === 'aws'" class="w-44">
					<UiSelect v-model="boxes[provider].region" block searchable :label="t('import.cloud.region')" :options="regionOptions(provider)" />
				</div>
				<button type="button" class="btn-secondary" :disabled="boxes[provider].busy || !boxes[provider].status!.scopes.length" @click="search(provider)">
					<Loader2 v-if="boxes[provider].busy" class="size-3.5 animate-spin" /><Search v-else class="size-3.5" />{{ boxes[provider].busy ? t('import.cloud.searching') : t('import.cloud.search') }}
				</button>
			</div>
			<p v-if="boxes[provider].error" class="mt-2 ml-12 field-error">{{ boxes[provider].error }}</p>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.provider {
		@apply rounded-lg border border-zinc-200 px-3 py-2.5;
	}
	/* Nothing to do there yet: quieter. */
	.provider[data-state='missing'] {
		@apply opacity-60;
	}
	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
</style>
