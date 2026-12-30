<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Plus, Trash2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { BT_ROW_VERSIONS, type BigtableRequest, type BtCell, type BtFamily, type BtRow } from '../../../shared/bigtable';
	import { isProtected } from '../../composables/useEnvironments';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { formatBytes, formatCount } from '../../format';
	import { shortcut } from '../../keys';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import ValueDecoder from '../data/ValueDecoder.vue';
	import { bytesOf, decodable, eightBytes } from '../data/valueFormats';
	import { cellTime, parseCellTime, useGcText } from './btFormat';

	/**
	 * One Bigtable row: its columns by column family, each with its newest value. A column with older
	 * versions has a chevron that shows them (with their timestamps), how many a family keeps is its
	 * garbage collection policy, shown beside the family. A click on a value opens it below its line,
	 * decoded when it is serialized or binary (8 bytes: as a 64-bit number). On writable connections:
	 * changing a value (the same version, written again), deleting one version or the whole column,
	 * adding cells and deleting the row. Deleting asks, protected connections ask always.
	 */
	const props = defineProps<{ connection: Connection; instance: string; table: string; rowKey: string; families: BtFamily[] }>();
	/** `changed`: the row is different now (deleted: `gone`). */
	const emit = defineEmits<{ changed: [gone: boolean] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const gcText = useGcText();
	const writable = computed(() => !props.connection.readOnly);
	const api = (request: BigtableRequest) => window.api.connections.bigtable(props.connection.id, request);
	const where = computed(() => ({ instance: props.instance, table: props.table, key: props.rowKey }));

	// ---- reading ----
	const row = ref<BtRow | null>(null);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const gone = ref<boolean>(false);
	async function load(): Promise<void> {
		loading.value = true;
		const key = props.rowKey;
		try {
			const result = await api({ op: 'row', ...where.value, versions: BT_ROW_VERSIONS });
			if (key !== props.rowKey || result.op !== 'row') return;
			row.value = result.row;
			gone.value = result.row === null;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}

	interface Column {
		id: string;
		family: string;
		qualifier: string;
		/** Newest first; the first is the column's value. */
		versions: BtCell[];
	}
	/** The columns by family, in the table's family order (families without cells are left out). */
	const groups = computed(() => {
		const cells = row.value?.cells ?? [];
		const names = [...new Set([...props.families.map(f => f.name), ...cells.map(c => c.family)])];
		return names
			.map(name => {
				const columns: Column[] = [];
				for (const c of cells.filter(x => x.family === name)) {
					const last = columns.at(-1);
					if (last && last.qualifier === c.qualifier) last.versions.push(c);
					else columns.push({ id: `${c.family}\u001f${c.qualifier}`, family: c.family, qualifier: c.qualifier, versions: [c] });
				}
				return { name, family: props.families.find(f => f.name === name) ?? null, columns };
			})
			.filter(g => g.columns.length);
	});
	const columnCount = computed(() => groups.value.reduce((n, g) => n + g.columns.length, 0));
	const cellId = (c: BtCell): string => `${c.family}\u001f${c.qualifier}\u001f${c.timestamp}`;

	// ---- older versions, shown per column ----
	const expanded = ref<Set<string>>(new Set());
	function toggleVersions(column: Column): void {
		const next = new Set(expanded.value);
		if (next.has(column.id)) next.delete(column.id);
		else next.add(column.id);
		expanded.value = next;
	}
	/** The lines of a column: its newest value, and the older versions when shown. */
	const linesOf = (column: Column): BtCell[] => (expanded.value.has(column.id) ? column.versions : column.versions.slice(0, 1));

	// ---- one value, opened ----
	const open = ref<string | null>(null);
	const draft = ref<string>('');
	const openCell = computed(() => (row.value?.cells ?? []).find(c => cellId(c) === open.value) ?? null);
	function toggle(c: BtCell): void {
		if (open.value === cellId(c)) return void (open.value = null);
		open.value = cellId(c);
		draft.value = c.value;
	}
	/**
	 * A value's line: 8 bytes read as the 64-bit number they most likely are (big-endian, as HBase-style
	 * clients write them), the rest as stored. 8 bytes that read as plain words stay text.
	 */
	function preview(c: BtCell): { text: string; kind: 'int64' | 'float64' | null } {
		const plain = { text: c.value.slice(0, 300) || '·', kind: null };
		if (c.bytes !== 8 || c.truncated || /^[\w .,:/-]{8}$/.test(c.value)) return plain;
		const bytes = bytesOf(c.value);
		const kind = bytes.length === 8 ? eightBytes(bytes) : null;
		if (!kind) return plain;
		const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
		return { text: kind === 'int64' ? view.getBigInt64(0).toString() : String(view.getFloat64(0)), kind };
	}
	/** The 8 bytes of a number cell as hex pairs (its text form would be noise like `@+333333`). */
	const hexOf = (c: BtCell): string => [...bytesOf(c.value)].map(b => b.toString(16).padStart(2, '0')).join(' ');
	const dirty = computed(() => !!openCell.value && draft.value !== openCell.value.value);

	// ---- writing ----
	const busy = ref<boolean>(false);
	async function allowed(title: string, destructive: boolean): Promise<boolean> {
		if (!isProtected(props.connection) && !destructive) return true;
		return confirm({
			title,
			message: isProtected(props.connection) ? t('bigtable.protected', { name: props.connection.name }) : undefined,
			confirmLabel: destructive ? t('bigtable.delete') : t('bigtable.save'),
			cancelLabel: t('bigtable.cancel'),
			destructive,
			...(isProtected(props.connection) ? { typeToConfirm: props.connection.name, typeLabel: t('bigtable.typeName', { name: props.connection.name }) } : {}),
		});
	}
	async function run(request: BigtableRequest, done: string): Promise<boolean> {
		busy.value = true;
		try {
			await api(request);
			showToast(done, 'success', 2500);
			await load();
			emit('changed', gone.value);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return false;
		} finally {
			busy.value = false;
		}
	}
	const column = (c: BtCell): string => `${c.family}:${c.qualifier}`;
	async function saveCell(c: BtCell, value: string): Promise<void> {
		if (!(await allowed(t('bigtable.saveTitle', { column: column(c) }), false))) return;
		// The same version written again: Bigtable keeps one value per column and timestamp.
		await run({ op: 'setCell', ...where.value, family: c.family, qualifier: c.qualifier, value, timestamp: c.timestamp }, t('bigtable.saved', { column: column(c) }));
	}
	async function deleteVersion(c: BtCell): Promise<void> {
		if (!(await allowed(t('bigtable.deleteVersionTitle', { column: column(c), time: cellTime(c.timestamp) }), true))) return;
		open.value = null;
		await run({ op: 'deleteCells', ...where.value, family: c.family, qualifier: c.qualifier, timestamp: c.timestamp }, t('bigtable.versionDeleted', { column: column(c) }));
	}
	async function deleteColumn(c: BtCell): Promise<void> {
		if (!(await allowed(t('bigtable.deleteColumnTitle', { column: column(c) }), true))) return;
		open.value = null;
		await run({ op: 'deleteCells', ...where.value, family: c.family, qualifier: c.qualifier, timestamp: null }, t('bigtable.columnDeleted', { column: column(c) }));
	}
	async function deleteRow(): Promise<void> {
		if (!(await allowed(t('bigtable.deleteRowTitle', { key: props.rowKey }), true))) return;
		busy.value = true;
		try {
			await api({ op: 'deleteRow', ...where.value });
			showToast(t('bigtable.rowDeleted', { key: props.rowKey }), 'success', 2500);
			emit('changed', true);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}

	// ---- a new cell ----
	const adding = ref<boolean>(false);
	const cellDraft = ref<{ family: string; qualifier: string; value: string; time: string }>({ family: '', qualifier: '', value: '', time: '' });
	const familyOptions = computed(() => props.families.map(f => ({ value: f.name, label: f.name })));
	function startAdd(family?: string): void {
		cellDraft.value = { family: family ?? props.families[0]?.name ?? '', qualifier: '', value: '', time: '' };
		adding.value = true;
	}
	const timeProblem = computed(() => (cellDraft.value.time.trim() && parseCellTime(cellDraft.value.time) === undefined ? t('bigtable.badTime') : ''));
	async function addCell(): Promise<void> {
		const d = cellDraft.value;
		const time = d.time.trim() ? parseCellTime(d.time) : null;
		if (!d.family || time === undefined || busy.value) return;
		if (!(await allowed(t('bigtable.saveTitle', { column: `${d.family}:${d.qualifier}` }), false))) return;
		if (await run({ op: 'setCell', ...where.value, family: d.family, qualifier: d.qualifier, value: d.value, timestamp: time }, t('bigtable.saved', { column: `${d.family}:${d.qualifier}` }))) adding.value = false;
	}

	// Read once everything above exists (the watch runs right away).
	watch(
		() => [props.connection.id, props.instance, props.table, props.rowKey],
		() => {
			open.value = null;
			adding.value = false;
			expanded.value = new Set();
			void load();
		},
		{ immediate: true },
	);
	defineExpose({ reload: load });
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-5 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-if="gone" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('bigtable.gone', { key: rowKey }) }}</div>
		<template v-else-if="row">
			<header class="shrink-0 border-b border-zinc-200 px-5 py-4">
				<div class="flex items-start gap-3">
					<h2 class="min-w-0 flex-1 font-mono text-[13px] font-medium break-all text-zinc-900" data-selectable>{{ rowKey }}</h2>
					<button v-if="writable" type="button" class="action danger" :disabled="busy" @click="deleteRow"><Trash2 class="size-3.5" />{{ t('bigtable.deleteRow') }}</button>
				</div>
				<p class="mt-2 text-xs text-zinc-500 tabular-nums">
					{{ t('bigtable.rowFacts', { cells: formatCount(row.cells.length), columns: formatCount(columnCount) }) }}
					<span v-if="row.capped" class="text-amber-700">· {{ t('bigtable.rowCapped') }}</span>
				</p>
			</header>

			<div class="min-h-0 flex-1 overflow-y-auto px-5 py-4">
				<p v-if="!groups.length" class="text-xs text-zinc-400">{{ t('bigtable.noCells') }}</p>
				<section v-for="g in groups" :key="g.name" class="mb-5">
					<h3 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
						<span class="font-mono text-zinc-800">{{ g.name }}</span>
						<span v-if="g.family" class="font-normal text-zinc-400" :title="t('bigtable.gcTitle', { rule: g.family.gcRule })">{{ gcText(g.family) }}</span>
						<button v-if="writable" type="button" class="icon-btn ml-auto" :title="t('bigtable.addCellIn', { family: g.name })" @click="startAdd(g.name)"><Plus class="size-3.5" /></button>
					</h3>
					<ul class="border-y border-zinc-200 text-xs">
						<li v-for="col in g.columns" :key="col.id" class="border-b border-zinc-900/[0.06] last:border-b-0">
							<div v-for="(c, i) in linesOf(col)" :key="cellId(c)" :class="{ 'bg-zinc-50/70': i > 0 }">
								<div class="grid h-8 grid-cols-[1.25rem_minmax(6rem,12rem)_10.5rem_minmax(0,1fr)_4rem] items-center gap-2 px-1">
									<button
										v-if="i === 0 && col.versions.length > 1"
										type="button"
										class="grid size-5 place-items-center rounded text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-800"
										:title="expanded.has(col.id) ? t('bigtable.hideVersions') : t('bigtable.showVersions', { n: col.versions.length - 1 }, col.versions.length - 1)"
										:aria-expanded="expanded.has(col.id)"
										@click="toggleVersions(col)"
									>
										<ChevronRight class="size-3.5 transition-transform" :class="{ 'rotate-90': expanded.has(col.id) }" />
									</button>
									<span v-else />
									<span class="flex min-w-0 items-center gap-1.5 font-mono">
										<template v-if="i === 0">
											<span class="truncate text-zinc-900" :title="c.qualifier">{{ c.qualifier || t('bigtable.emptyQualifier') }}</span>
											<span v-if="col.versions.length > 1" class="shrink-0 rounded bg-zinc-100 px-1 font-sans text-[10px] text-zinc-500 tabular-nums">{{
												t('bigtable.versionsBadge', { n: col.versions.length }, col.versions.length)
											}}</span>
										</template>
										<span v-else class="truncate pl-2 font-sans text-[11px] text-zinc-400">{{ t('bigtable.olderVersion') }}</span>
									</span>
									<span class="truncate text-zinc-500 tabular-nums" :title="String(c.timestamp)">{{ cellTime(c.timestamp) }}</span>
									<button
										type="button"
										class="truncate text-left font-mono text-zinc-700 hover:text-zinc-950"
										:class="{ 'text-zinc-500': i > 0 }"
										:title="c.value.slice(0, 500)"
										:aria-expanded="open === cellId(c)"
										@click="toggle(c)"
									>
										{{ preview(c).text }}<span v-if="preview(c).kind" class="ml-1.5 font-sans text-[10px] text-zinc-400">{{ t(`data.decode.formats.${preview(c).kind}`) }}</span>
									</button>
									<span class="text-right text-[11px] text-zinc-400 tabular-nums">{{ formatBytes(c.bytes) }}</span>
								</div>
								<div v-if="open === cellId(c)" class="flex flex-col gap-2 border-t border-zinc-900/[0.06] bg-zinc-50/60 px-6 py-3">
									<p class="font-mono text-[11px] text-zinc-500" data-selectable
										>{{ column(c) }} · {{ c.timestamp }} µs<template v-if="c.labels?.length"> · {{ c.labels.join(', ') }}</template></p
									>
									<p v-if="c.truncated" class="text-xs text-amber-700">{{ t('bigtable.truncated', { size: formatBytes(c.bytes) }) }}</p>
									<p v-if="preview(c).kind" class="font-mono text-[11px] text-zinc-500" data-selectable>{{ t('bigtable.storedBytes', { hex: hexOf(c) }) }}</p>
									<textarea
										v-else
										v-model="draft"
										class="input min-h-24 resize-y py-2 font-mono leading-relaxed"
										spellcheck="false"
										:readonly="!writable || c.truncated"
										:aria-label="t('bigtable.value')"
										@keydown.meta.enter.prevent="dirty && saveCell(c, draft)"
										@keydown.ctrl.enter.prevent="dirty && saveCell(c, draft)"
									/>
									<div v-if="writable" class="flex items-center gap-2">
										<button type="button" class="action danger" :disabled="busy" @click="deleteVersion(c)">{{ t('bigtable.deleteVersion') }}</button>
										<button type="button" class="action danger" :disabled="busy" @click="deleteColumn(c)">{{ t('bigtable.deleteColumn') }}</button>
										<template v-if="dirty && !preview(c).kind">
											<button type="button" class="action ml-auto" @click="draft = c.value">{{ t('bigtable.discard') }}</button>
											<button type="button" class="submit" :disabled="busy" @click="saveCell(c, draft)"
												>{{ t('bigtable.save') }} <kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd></button
											>
										</template>
									</div>
									<ValueDecoder v-if="decodable(c.value) || preview(c).kind" :key="cellId(c)" :value="c.value" :initial-format="preview(c).kind ?? 'auto'" :editable="writable && !c.truncated" @save="next => saveCell(c, next)" />
								</div>
							</div>
						</li>
					</ul>
				</section>

				<template v-if="writable">
					<button v-if="!adding" type="button" class="action" :disabled="!families.length" @click="startAdd()"><Plus class="size-3.5" />{{ t('bigtable.addCell') }}</button>
					<form v-else class="max-w-xl rounded-lg border border-zinc-200 p-3 text-xs" @submit.prevent="addCell">
						<h3 class="mb-3 text-[13px] font-semibold text-zinc-900">{{ t('bigtable.addCell') }}</h3>
						<div class="grid grid-cols-[6.5rem_1fr] items-center gap-x-3 gap-y-2.5">
							<span class="text-zinc-500">{{ t('bigtable.family') }}</span>
							<UiSelect v-model="cellDraft.family" block :options="familyOptions" :label="t('bigtable.family')" />
							<label for="bt-cell-qualifier" class="text-zinc-500">{{ t('bigtable.qualifier') }}</label>
							<input id="bt-cell-qualifier" v-model="cellDraft.qualifier" class="input h-8 font-mono" spellcheck="false" autofocus />
							<label for="bt-cell-value" class="self-start pt-2 text-zinc-500">{{ t('bigtable.value') }}</label>
							<textarea id="bt-cell-value" v-model="cellDraft.value" class="input min-h-24 py-2 font-mono" spellcheck="false" :placeholder="t('bigtable.valuePlaceholder')" />
							<label for="bt-cell-time" class="text-zinc-500">{{ t('bigtable.timestamp') }}</label>
							<input id="bt-cell-time" v-model="cellDraft.time" class="input h-8 font-mono" spellcheck="false" :placeholder="t('bigtable.timestampPlaceholder')" :aria-invalid="!!timeProblem" />
							<p v-if="timeProblem" class="col-start-2 -mt-1 text-[11px] text-rose-600">{{ timeProblem }}</p>
						</div>
						<div class="mt-4 flex justify-end gap-2">
							<button type="button" class="action" @click="adding = false">{{ t('bigtable.cancel') }}</button>
							<button type="submit" class="submit" :disabled="!cellDraft.family || !!timeProblem || busy">{{ t('bigtable.save') }}</button>
						</div>
					</form>
				</template>
			</div>
		</template>
		<div v-else-if="loading" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('connPage.loading') }}</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.input {
		@apply rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400;
	}
	.icon-btn {
		@apply inline-grid size-6 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.action.danger {
		@apply text-rose-600 hover:border-rose-200 hover:text-rose-700;
	}
	.submit {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
