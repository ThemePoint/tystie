<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, RefreshCw, Rows3, Search, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { BT_LIST_MAX, type BigtableRequest, type BtFamily, type BtRange, type BtRowSummary } from '../../../shared/bigtable';
	import { isProtected } from '../../composables/useEnvironments';
	import { useWriteSafety } from '../../composables/useWriteSafety';
	import { showToast } from '../../composables/useToast';
	import { formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import { ask } from '../query/writeGuard';
	import UiSelect from '../ui/UiSelect.vue';
	import BigtableRowDetail from './BigtableRowDetail.vue';
	import { cellTime, parseCellTime, useGcText } from './btFormat';

	/**
	 * A Bigtable table: its rows in key order beside the chosen row's cells. The search field takes a
	 * key prefix, or `start..end` for a key range (start included, end not, either side may be left
	 * out). Pages of BT_PAGE rows, more on demand. On writable connections: a new row (its first cell)
	 * and deleting every row of the prefix, counted first and asked like the console's writes.
	 */
	const props = defineProps<{ connection: Connection; instance: string; table: string }>();
	const { t } = useI18n();
	const gcText = useGcText();
	const { settings } = useWriteSafety();
	const api = (request: BigtableRequest) => window.api.connections.bigtable(props.connection.id, request);
	const writable = computed(() => !props.connection.readOnly);
	const BT_PAGE = Math.min(200, BT_LIST_MAX);

	/** The search field as a range: `a..b` is a key range, anything else a prefix. */
	function rangeOf(text: string): BtRange {
		const at = text.indexOf('..');
		if (at < 0) return { prefix: text, start: '', end: '' };
		return { prefix: '', start: text.slice(0, at), end: text.slice(at + 2) };
	}

	// ---- the list ----
	const search = ref<string>('');
	/** The search the list shows (the field may hold a newer one). */
	const searched = ref<string>('');
	const rows = ref<BtRowSummary[]>([]);
	const families = ref<BtFamily[]>([]);
	const more = ref<boolean>(false);
	const loaded = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const selected = ref<string | null>(null);
	const creating = ref<boolean>(false);

	async function load(next: boolean = false): Promise<void> {
		loading.value = true;
		const term = next ? searched.value : search.value;
		const from = next ? (rows.value.at(-1)?.key ?? null) : null;
		try {
			const result = await api({ op: 'rows', instance: props.instance, table: props.table, range: rangeOf(term), after: from, limit: BT_PAGE });
			if (result.op !== 'rows') return;
			rows.value = next ? [...rows.value, ...result.rows] : result.rows;
			if (!next) families.value = result.families;
			more.value = result.more;
			searched.value = term;
			loaded.value = true;
			error.value = '';
			if (!next && selected.value !== null && !result.rows.some(r => r.key === selected.value)) selected.value = null;
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(
		() => [props.connection.id, props.instance, props.table],
		() => {
			search.value = '';
			selected.value = null;
			creating.value = false;
			rows.value = [];
			loaded.value = false;
			void load();
		},
		{ immediate: true },
	);
	const detail = ref<InstanceType<typeof BigtableRowDetail> | null>(null);
	defineExpose({
		refresh: async (): Promise<void> => {
			await load();
			await detail.value?.reload();
		},
	});
	const clearSearch = (): void => {
		search.value = '';
		void load();
	};

	function changed(gone: boolean): void {
		if (!gone) return;
		const at = rows.value.findIndex(r => r.key === selected.value);
		if (at >= 0) rows.value.splice(at, 1);
		selected.value = rows.value[Math.min(at, rows.value.length - 1)]?.key ?? null;
	}
	const summary = computed(() => (more.value ? t('bigtable.firstN', { n: formatCount(rows.value.length) }) : t('bigtable.rowsN', { n: formatCount(rows.value.length) }, rows.value.length)));

	// ---- a new row ----
	const draft = ref<{ key: string; family: string; qualifier: string; value: string; time: string }>({ key: '', family: '', qualifier: '', value: '', time: '' });
	const familyOptions = computed(() => families.value.map(f => ({ value: f.name, label: f.name, detail: gcText(f) })));
	function startCreate(): void {
		const r = rangeOf(searched.value);
		draft.value = { key: r.prefix, family: families.value[0]?.name ?? '', qualifier: '', value: '', time: '' };
		creating.value = true;
		selected.value = null;
	}
	const timeProblem = computed(() => (draft.value.time.trim() && parseCellTime(draft.value.time) === undefined ? t('bigtable.badTime') : ''));
	const saving = ref<boolean>(false);
	async function create(): Promise<void> {
		const d = draft.value;
		const time = d.time.trim() ? parseCellTime(d.time) : null;
		if (!d.key || !d.family || time === undefined || saving.value) return;
		if (isProtected(props.connection)) {
			const ok = await ask({ connection: props.connection, protectedEnv: true, writes: 1, risks: [], threshold: settings.value.rowThreshold, transaction: false, typeName: false });
			if (!ok) return;
		}
		saving.value = true;
		try {
			await api({ op: 'setCell', instance: props.instance, table: props.table, key: d.key, family: d.family, qualifier: d.qualifier, value: d.value, timestamp: time });
			showToast(t('bigtable.rowCreated', { key: d.key }), 'success', 2500);
			creating.value = false;
			await load();
			selected.value = d.key;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			saving.value = false;
		}
	}

	// ---- deleting the rows of a prefix ----
	const deleting = ref<boolean>(false);
	/** Only a prefix (or every row) is deleted: a range has no such operation in Bigtable. */
	const canDeletePrefix = computed(() => writable.value && loaded.value && !searched.value.includes('..') && rows.value.length > 0);
	async function deletePrefix(): Promise<void> {
		const prefix = searched.value;
		if (deleting.value) return;
		deleting.value = true;
		try {
			const counted = await api({ op: 'count', instance: props.instance, table: props.table, prefix });
			if (counted.op !== 'count') return;
			const n = counted.count;
			if (n === 0) return showToast(t('bigtable.prefixEmpty', { prefix }), 'success', 3000);
			if (counted.capped) return showToast(t('bigtable.tooManyToDelete', { n: formatCount(n) }), 'error', 6000);
			const threshold = settings.value.rowThreshold;
			const all = !prefix;
			const ok = await ask({
				connection: props.connection,
				protectedEnv: isProtected(props.connection),
				writes: 1,
				risks: [
					{
						sql: all ? `cbt deleteallrows ${props.table}` : `cbt deleterows ${props.table} prefix=${prefix}`,
						check: { kind: 'delete', unfiltered: true, dml: false, lang: 'bigtable', op: all ? 'deleteAll' : 'deletePrefix', target: all ? props.table : prefix, unit: 'row' },
						rows: n,
						unfiltered: true,
						large: n > threshold,
					},
				],
				threshold,
				transaction: false,
				// The whole table, or a protected connection: the name is typed.
				typeName: all || isProtected(props.connection),
			});
			if (!ok) return;
			const result = await api({ op: 'deletePrefix', instance: props.instance, table: props.table, prefix, expected: n });
			showToast(t('bigtable.prefixDeleted', { n: formatCount(result.op === 'deletePrefix' ? result.deleted : n) }), 'success', 3000);
			selected.value = null;
			await load();
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			deleting.value = false;
		}
	}
</script>

<template>
	<div class="flex h-full min-h-0">
		<div class="flex w-[38%] max-w-lg min-w-64 shrink-0 flex-col border-r border-zinc-200">
			<form class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3 text-xs" @submit.prevent="load()">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input
					v-model="search"
					class="h-full min-w-0 flex-1 bg-transparent font-mono text-zinc-900 outline-none placeholder:font-sans placeholder:text-zinc-400"
					:placeholder="t('bigtable.searchPlaceholder')"
					:aria-label="t('bigtable.search')"
					spellcheck="false"
				/>
				<button v-if="searched" type="button" class="tool" :title="t('data.clearFilter')" @click="clearSearch"><X class="size-3.5" /></button>
				<button type="submit" class="tool" :title="t('bigtable.refresh')"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<button v-if="writable" type="button" class="tool" :title="t('bigtable.newRow')" :disabled="!families.length" @click="startCreate"><Plus class="size-4" /></button>
				<button v-if="canDeletePrefix" type="button" class="tool hover:text-rose-700" :disabled="deleting" :title="searched ? t('bigtable.deletePrefix', { prefix: searched }) : t('bigtable.deleteAll')" @click="deletePrefix"
					><Trash2 class="size-3.5"
				/></button>
			</form>
			<div v-if="families.length" class="flex h-8 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-zinc-200 px-3 text-[11px] whitespace-nowrap text-zinc-500">
				<span>{{ t('bigtable.families') }}</span>
				<span v-for="f in families" :key="f.name" class="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-zinc-700" :title="gcText(f)">{{ f.name }}</span>
			</div>
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<ul class="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" :aria-label="t('bigtable.rows')">
				<li
					v-for="row in rows"
					:key="row.key"
					role="option"
					:aria-selected="row.key === selected && !creating"
					class="row"
					:class="row.key === selected && !creating ? 'bg-zinc-100' : 'hover:bg-zinc-50'"
					@click="
						selected = row.key;
						creating = false;
					"
				>
					<Rows3 class="size-3.5 shrink-0 text-zinc-400" />
					<span class="min-w-0 flex-1 truncate font-mono text-zinc-900" :title="row.key">{{ row.key }}</span>
					<span class="shrink-0 text-[11px] text-zinc-400 tabular-nums" :title="row.families.join(', ')">{{ t('bigtable.columnsN', { n: row.columns }, row.columns) }}</span>
					<span v-if="row.latest" class="hidden shrink-0 text-[11px] text-zinc-400 tabular-nums xl:inline">{{ cellTime(row.latest).slice(0, 16) }}</span>
				</li>
				<li v-if="loaded && !rows.length" class="px-4 py-8 text-center text-xs text-zinc-400">{{ searched ? t('bigtable.noMatches') : t('bigtable.noRows') }}</li>
				<li v-if="more" class="px-2 py-1.5">
					<button type="button" class="action w-full justify-center" :disabled="loading" @click="load(true)">{{ t('bigtable.loadMore') }}</button>
				</li>
			</ul>
			<div class="flex h-9 shrink-0 items-center gap-3 border-t border-zinc-200 px-3 text-[11px] text-zinc-500 tabular-nums">
				<span class="truncate">{{ loaded ? summary : '' }}</span>
				<span class="ml-auto truncate font-mono text-zinc-400">{{ instance }}/{{ table }}</span>
			</div>
		</div>

		<form v-if="creating" class="min-w-0 flex-1 overflow-y-auto px-5 py-4 text-xs" @submit.prevent="create">
			<h2 class="mb-1 text-[13px] font-semibold text-zinc-900">{{ t('bigtable.newRow') }}</h2>
			<p class="mb-4 text-zinc-500">{{ t('bigtable.newRowHint') }}</p>
			<div class="grid max-w-xl grid-cols-[7rem_1fr] items-center gap-x-3 gap-y-2.5">
				<label for="bt-new-key" class="text-zinc-500">{{ t('bigtable.rowKey') }}</label>
				<input id="bt-new-key" v-model="draft.key" class="input font-mono" spellcheck="false" autofocus />
				<span class="text-zinc-500">{{ t('bigtable.family') }}</span>
				<UiSelect v-model="draft.family" block :options="familyOptions" :label="t('bigtable.family')" />
				<label for="bt-new-qualifier" class="text-zinc-500">{{ t('bigtable.qualifier') }}</label>
				<input id="bt-new-qualifier" v-model="draft.qualifier" class="input font-mono" spellcheck="false" />
				<label for="bt-new-value" class="self-start pt-2 text-zinc-500">{{ t('bigtable.value') }}</label>
				<textarea id="bt-new-value" v-model="draft.value" class="input min-h-32 py-2 font-mono" spellcheck="false" :placeholder="t('bigtable.valuePlaceholder')" />
				<label for="bt-new-time" class="text-zinc-500">{{ t('bigtable.timestamp') }}</label>
				<input id="bt-new-time" v-model="draft.time" class="input font-mono" spellcheck="false" :placeholder="t('bigtable.timestampPlaceholder')" :aria-invalid="!!timeProblem" />
				<p v-if="timeProblem" class="col-start-2 -mt-1 text-[11px] text-rose-600">{{ timeProblem }}</p>
			</div>
			<div class="mt-5 flex max-w-xl justify-end gap-2">
				<button type="button" class="action" @click="creating = false">{{ t('bigtable.cancel') }}</button>
				<button type="submit" class="submit" :disabled="!draft.key || !draft.family || !!timeProblem || saving">{{ t('bigtable.create') }}</button>
			</div>
		</form>
		<div v-else-if="selected" class="min-w-0 flex-1">
			<BigtableRowDetail ref="detail" :connection="connection" :instance="instance" :table="table" :row-key="selected" :families="families" @changed="changed" />
		</div>
		<div v-else class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('bigtable.pick') }}</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.row {
		@apply mx-1 flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-xs;
	}
	.input {
		@apply h-8 rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400;
	}
	.action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.submit {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
