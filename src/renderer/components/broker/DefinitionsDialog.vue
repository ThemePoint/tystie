<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileUp, TriangleAlert } from 'lucide-vue-next';
	import { DEFINITIONS_MAX_BYTES, type DefinitionsSummary } from '../../../shared/broker';
	import { isProtected } from '../../composables/useEnvironments';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * RabbitMQ definitions: export a vhost (or, for administrators, the whole server) as JSON, or import a
	 * file into a vhost after a look at what it holds and what exists already. An import only adds or
	 * overwrites; RabbitMQ never deletes anything that way.
	 */
	const props = defineProps<{ connectionId: string; vhost: string; mode: 'export' | 'import' }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));
	const call = (request: Parameters<typeof window.api.connections.broker>[1]) => window.api.connections.broker(props.connectionId, request);
	const busy = ref<boolean>(false);
	const error = ref<string>('');

	// ---- export ----
	const admin = ref<boolean>(false);
	const scope = ref<'vhost' | 'server'>('vhost');
	if (props.mode === 'export')
		void call({ op: 'definitionsAccess', vhost: props.vhost })
			.then(r => (admin.value = r.op === 'definitionsAccess' && r.admin))
			.catch(() => undefined);
	async function runExport(): Promise<void> {
		busy.value = true;
		error.value = '';
		try {
			const r = await call({ op: 'exportDefinitions', vhost: props.vhost, server: scope.value === 'server' });
			if (r.op !== 'exportDefinitions' || !r.file) return;
			showToast(t('broker.definitions.exported', { file: r.file.split(/[/\\]/).pop() ?? r.file, summary: countText(r.counts) }), 'success', 4000);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
	const countText = (counts: Record<string, number | undefined>): string =>
		Object.entries(counts)
			.filter(([, n]) => n !== undefined)
			.map(([k, n]) => `${n} ${t(`broker.definitions.kinds.${k}`)}`)
			.join(', ');

	// ---- import ----
	const picker = ref<HTMLInputElement | null>(null);
	const fileName = ref<string>('');
	const definitions = ref<Record<string, unknown> | null>(null);
	const summary = ref<DefinitionsSummary | null>(null);
	const source = ref<string>('');
	const typed = ref<string>('');
	async function pickFile(event: Event): Promise<void> {
		const file = (event.target as HTMLInputElement).files?.[0];
		(event.target as HTMLInputElement).value = '';
		if (!file) return;
		error.value = '';
		summary.value = null;
		definitions.value = null;
		fileName.value = file.name;
		if (file.size > DEFINITIONS_MAX_BYTES) {
			error.value = t('broker.definitions.tooLarge', { mb: DEFINITIONS_MAX_BYTES / 1024 / 1024 });
			return;
		}
		try {
			const parsed: unknown = JSON.parse(await file.text());
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(t('broker.definitions.notDefinitions'));
			definitions.value = parsed as Record<string, unknown>;
			source.value = '';
			await preview();
		} catch (err) {
			error.value = err instanceof SyntaxError ? t('broker.definitions.notJson') : cleanError(err);
		}
	}
	async function preview(): Promise<void> {
		if (!definitions.value) return;
		// A whole-server file with several vhosts: which one to import is chosen first.
		if (sources.value.length > 1 && !source.value) {
			summary.value = null;
			return;
		}
		busy.value = true;
		error.value = '';
		try {
			const r = await call({ op: 'previewDefinitions', vhost: props.vhost, definitions: definitions.value, ...(source.value ? { source: source.value } : {}) });
			if (r.op === 'previewDefinitions') summary.value = r.summary;
		} catch (err) {
			summary.value = null;
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
	/** Vhosts of a whole-server file, offered when the file holds more than one. */
	const sources = computed(() => {
		const d = definitions.value;
		if (!d) return [];
		const names = new Set<string>();
		for (const k of ['queues', 'exchanges', 'bindings', 'policies', 'parameters']) for (const x of Array.isArray(d[k]) ? d[k] : []) if (x && typeof (x as { vhost?: unknown }).vhost === 'string') names.add((x as { vhost: string }).vhost);
		return [...names].sort().map(v => ({ value: v, label: v }));
	});
	const pickSource = (value: string): void => {
		source.value = value;
		void preview();
	};
	const total = computed(() => summary.value?.kinds.reduce((n, k) => n + k.total, 0) ?? 0);
	const overwrites = computed(() => summary.value?.kinds.reduce((n, k) => n + k.existing.length, 0) ?? 0);
	const confirmed = computed(() => !production.value || typed.value.trim() === props.vhost);
	async function runImport(): Promise<void> {
		if (!definitions.value || !summary.value || readOnly.value || !confirmed.value) return;
		busy.value = true;
		error.value = '';
		try {
			const r = await call({ op: 'importDefinitions', vhost: props.vhost, definitions: definitions.value, ...(summary.value.source ? { source: summary.value.source } : {}) });
			if (r.op === 'importDefinitions') showToast(t('broker.definitions.imported', { vhost: props.vhost, summary: countText(r.counts) }), 'success', 4000);
			void explorer.refresh(props.connectionId);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(mode === 'export' ? 'broker.definitions.exportTitle' : 'broker.definitions.importTitle', { vhost })" :close-label="t('broker.cancel')" width="max-w-lg" @close="emit('close')">
		<div v-if="mode === 'export'" class="flex flex-col gap-4">
			<p class="text-zinc-600">{{ t('broker.definitions.exportIntro') }}</p>
			<fieldset class="flex flex-col gap-2">
				<label class="option" :class="{ chosen: scope === 'vhost' }">
					<input v-model="scope" type="radio" value="vhost" class="sr-only" />
					<span class="font-medium text-zinc-900">{{ t('broker.definitions.scopeVhost', { vhost }) }}</span>
					<span class="text-xs text-zinc-500">{{ t('broker.definitions.scopeVhostHint') }}</span>
				</label>
				<label v-if="admin" class="option" :class="{ chosen: scope === 'server' }">
					<input v-model="scope" type="radio" value="server" class="sr-only" />
					<span class="font-medium text-zinc-900">{{ t('broker.definitions.scopeServer') }}</span>
					<span class="text-xs text-zinc-500">{{ t('broker.definitions.scopeServerHint') }}</span>
				</label>
			</fieldset>
			<p v-if="scope === 'server'" class="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800"
				><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('broker.definitions.passwordHashes') }}</p
			>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</div>

		<div v-else class="flex flex-col gap-4">
			<p v-if="readOnly" class="flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-600"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('broker.definitions.readOnly') }}</p>
			<p class="text-zinc-600">{{ t('broker.definitions.importIntro') }}</p>
			<div class="flex items-center gap-2">
				<input ref="picker" type="file" accept=".json,application/json" class="hidden" @change="pickFile" />
				<button type="button" class="btn-secondary h-8! text-xs" :disabled="busy" @click="picker?.click()"><FileUp class="size-3.5" /> {{ t('broker.definitions.pickFile') }}</button>
				<span v-if="fileName" class="min-w-0 truncate font-mono text-xs text-zinc-600">{{ fileName }}</span>
			</div>

			<div v-if="sources.length > 1">
				<span class="field-label">{{ t('broker.definitions.source') }}</span>
				<UiSelect
					:model-value="source || summary?.source || ''"
					variant="field"
					block
					:options="[{ value: '', label: t('broker.definitions.sourcePick') }, ...sources]"
					:label="t('broker.definitions.source')"
					@update:model-value="pickSource"
				/>
			</div>

			<template v-if="summary">
				<table class="w-full text-xs">
					<thead class="text-left text-[11px] text-zinc-500">
						<tr>
							<th class="py-1 font-medium"></th>
							<th class="py-1 text-right font-medium">{{ t('broker.definitions.inFile') }}</th>
							<th class="py-1 pl-4 font-medium">{{ t('broker.definitions.existing', { vhost }) }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="k in summary.kinds" :key="k.kind" class="border-t border-zinc-100 align-top">
							<td class="py-1.5 text-zinc-700">{{ t(`broker.definitions.kinds.${k.kind}`) }}</td>
							<td class="py-1.5 text-right tabular-nums">{{ k.total }}</td>
							<td class="py-1.5 pl-4 text-zinc-600">
								<template v-if="k.existing.length">
									<span class="font-medium text-amber-700 tabular-nums">{{ k.existing.length }}</span>
									<span class="ml-1 font-mono break-all text-zinc-500" :title="k.existing.join('\n')">{{ k.existing.slice(0, 4).join(', ') }}{{ k.existing.length > 4 ? ' …' : '' }}</span>
								</template>
								<span v-else class="text-zinc-300">0</span>
							</td>
						</tr>
					</tbody>
				</table>
				<p v-if="summary.ignored.length" class="text-xs text-zinc-500">
					{{ t('broker.definitions.ignored', { list: summary.ignored.map(i => `${i.key} (${i.count})`).join(', ') }) }}
				</p>
				<p class="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-600">{{ t('broker.definitions.semantics') }}</p>
				<p v-if="overwrites" class="flex items-start gap-2 text-xs text-amber-800"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('broker.definitions.overwrites', { n: overwrites }) }}</p>
				<div v-if="production && !readOnly" class="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700">
					<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('ddl.production', { name: connection?.name ?? '' }) }}</p>
					<label class="block">
						<span class="mb-1 block">{{ t('ddl.typeName', { name: vhost }) }}</span>
						<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="vhost" />
					</label>
				</div>
			</template>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</div>

		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button v-if="mode === 'export'" type="button" class="btn-primary" :disabled="busy" @click="runExport">{{ t('broker.definitions.exportButton') }}</button>
			<button v-else type="button" :class="production ? 'btn-danger' : 'btn-primary'" :disabled="busy || readOnly || !summary || total === 0 || !confirmed" @click="runImport">
				{{ t('broker.definitions.importButton', { n: total }, total) }}
			</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.option {
		@apply flex cursor-pointer flex-col gap-0.5 rounded-lg border border-zinc-200 px-3 py-2.5 transition-colors hover:border-zinc-300;
	}
	.option.chosen {
		@apply border-zinc-900 bg-zinc-50;
	}
	.option:has(:focus-visible) {
		@apply ring-2 ring-zinc-400;
	}
</style>
