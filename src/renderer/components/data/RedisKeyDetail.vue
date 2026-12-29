<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { computed, nextTick, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Pencil, Plus, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { RedisEdit, RedisKeyValue } from '../../../shared/redisBrowser';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import ValueDecoder from './ValueDecoder.vue';
	import { decodable } from './valueFormats';
	import { redisTypeLabel, redisTypeTone, ttlText } from './redisFormat';
	import { shortcut } from '../../keys';

	/**
	 * One Redis key: name, type, TTL, size, and its content in an editor that fits the type: a text for
	 * strings and JSON, a field/value table for hashes, indexed items for lists, members for sets,
	 * scores for sorted sets, entries and consumer groups for streams. Every change is one command
	 * (or one MULTI), sent right away; the key is read again afterwards.
	 */
	const props = defineProps<{ connection: Connection; db: number; keyName: string }>();
	/** `changed`: the key is different now (null: deleted; another name: renamed). */
	const emit = defineEmits<{ changed: [key: string | null, value: RedisKeyValue | null] }>();

	const { t, locale } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	// ---- reading ----
	const PAGE = 200;
	const value = ref<RedisKeyValue | null>(null);
	const offset = ref<number>(0);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const gone = ref<boolean>(false);

	async function load(): Promise<void> {
		loading.value = true;
		try {
			const next = (await window.api.connections.redis(props.connection.id, { op: 'read', db: props.db, key: props.keyName, offset: offset.value, limit: PAGE })) as RedisKeyValue | null;
			value.value = next;
			gone.value = next === null;
			error.value = '';
			reset();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(
		() => [props.connection.id, props.db, props.keyName],
		() => {
			offset.value = 0;
			void load();
		},
		{ immediate: true },
	);
	defineExpose({ reload: load });

	// ---- changing ----
	const busy = ref<boolean>(false);
	async function change(edit: RedisEdit, done?: string): Promise<boolean> {
		busy.value = true;
		try {
			const next = (await window.api.connections.redis(props.connection.id, { op: 'edit', db: props.db, key: props.keyName, edit })) as RedisKeyValue | null;
			if (done) showToast(done);
			if (edit.op === 'delete' || edit.op === 'rename') {
				emit('changed', next?.key ?? null, next);
				return true;
			}
			value.value = next;
			offset.value = 0;
			reset();
			emit('changed', props.keyName, next);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
			return false;
		} finally {
			busy.value = false;
		}
	}

	// ---- header: name, TTL, delete ----
	const renaming = ref<string | null>(null);
	const ttlEdit = ref<string | null>(null);
	const renameInput = ref<HTMLInputElement | null>(null);
	const ttlInput = ref<HTMLInputElement | null>(null);
	async function startRename(): Promise<void> {
		renaming.value = props.keyName;
		await nextTick();
		renameInput.value?.select();
	}
	async function saveRename(): Promise<void> {
		if (renaming.value === null) return;
		const to = renaming.value.trim();
		renaming.value = null;
		if (to && to !== props.keyName) await change({ op: 'rename', to }, t('redis.renamed', { key: to }));
	}
	async function startTtl(): Promise<void> {
		ttlEdit.value = value.value?.ttl === null || value.value?.ttl === undefined ? '' : String(value.value.ttl);
		await nextTick();
		ttlInput.value?.select();
	}
	async function saveTtl(): Promise<void> {
		if (ttlEdit.value === null) return;
		const text = ttlEdit.value;
		ttlEdit.value = null;
		await change({ op: 'ttl', text });
	}
	async function removeKey(): Promise<void> {
		const ok = await confirm({
			title: t('redis.deleteTitle', { key: props.keyName }),
			message: [t('redis.deleteMessage'), isProtected(props.connection) ? t('activity.production') : ''].filter(Boolean).join(' '),
			confirmLabel: t('redis.delete'),
			cancelLabel: t('queue.cancel'),
			destructive: true,
		});
		if (ok) await change({ op: 'delete' }, t('redis.deleted', { key: props.keyName }));
	}
	const size = computed(() => {
		const v = value.value;
		if (!v) return '';
		const parts = [v.type === 'string' ? t('redis.bytes', { n: v.length.toLocaleString(locale.value) }) : t('redis.elements', { n: v.length.toLocaleString(locale.value) }, v.length)];
		if (v.memory !== null) parts.push(t('redis.memory', { size: bytes(v.memory) }));
		if (v.encoding) parts.push(v.encoding);
		return parts.join(' · ');
	});
	function bytes(n: number): string {
		if (n < 1024) return `${n} B`;
		if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
		return `${(n / 1024 / 1024).toFixed(1)} MB`;
	}

	// ---- strings and JSON: one text ----
	const text = ref<string>('');
	const original = computed(() => (value.value?.content.kind === 'string' || value.value?.content.kind === 'json' ? value.value.content.value : ''));
	const textDirty = computed(() => text.value !== original.value);
	/** New stored value from the decoder (same format, re-encoded). */
	const saveDecoded = async (next: string): Promise<void> => {
		if (await change({ op: 'setString', value: next }, t('redis.saved'))) text.value = next;
	};
	const saveText = (): Promise<boolean> => change(value.value?.content.kind === 'json' ? { op: 'setJson', value: text.value } : { op: 'setString', value: text.value }, t('redis.saved'));

	// ---- collections: rows of cells ----
	interface Row {
		id: string;
		cells: string[];
	}
	/** Per type: column titles, which ones can be edited, and how a row is saved, removed and added. */
	const table = computed(() => {
		const c = value.value?.content;
		if (!c) return null;
		switch (c.kind) {
			case 'hash':
				return {
					columns: [t('redis.field'), t('redis.value')],
					editable: [true, true],
					rows: c.entries.map(([f, v]) => ({ id: f, cells: [f, v] })),
					save: (row: Row, cells: string[]): RedisEdit => ({ op: 'hset', field: cells[0], value: cells[1], previous: row.id }),
					remove: (row: Row): RedisEdit => ({ op: 'hdel', field: row.id }),
					add: (cells: string[]): RedisEdit => ({ op: 'hset', field: cells[0], value: cells[1] }),
					addPlaceholders: [t('redis.field'), t('redis.value')],
				};
			case 'list':
				return {
					columns: ['#', t('redis.value')],
					editable: [false, true],
					rows: c.items.map((v, i) => ({ id: String(c.offset + i), cells: [String(c.offset + i), v] })),
					save: (row: Row, cells: string[]): RedisEdit => ({ op: 'lset', index: Number(row.id), value: cells[1] }),
					remove: (row: Row): RedisEdit => ({ op: 'lremAt', index: Number(row.id) }),
					add: (cells: string[]): RedisEdit => ({ op: 'push', end: pushEnd.value, value: cells[1] }),
					addPlaceholders: ['', t('redis.value')],
				};
			case 'set':
				return {
					columns: [t('redis.member')],
					editable: [true],
					rows: c.members.map(m => ({ id: m, cells: [m] })),
					save: (row: Row, cells: string[]): RedisEdit => ({ op: 'sadd', member: cells[0], previous: row.id }),
					remove: (row: Row): RedisEdit => ({ op: 'srem', member: row.id }),
					add: (cells: string[]): RedisEdit => ({ op: 'sadd', member: cells[0] }),
					addPlaceholders: [t('redis.member')],
				};
			case 'zset':
				return {
					columns: [t('redis.score'), t('redis.member')],
					editable: [true, true],
					rows: c.entries.map(([m, s]) => ({ id: m, cells: [String(s), m] })),
					save: (row: Row, cells: string[]): RedisEdit => ({ op: 'zadd', member: cells[1], score: Number(cells[0]), previous: row.id }),
					remove: (row: Row): RedisEdit => ({ op: 'zrem', member: row.id }),
					add: (cells: string[]): RedisEdit => ({ op: 'zadd', member: cells[1], score: Number(cells[0] || 0) }),
					addPlaceholders: [t('redis.score'), t('redis.member')],
				};
			case 'stream':
				return {
					columns: ['ID', t('redis.fields')],
					editable: [false, false],
					rows: c.entries.map(e => ({ id: e.id, cells: [e.id, e.fields.map(([k, v]) => `${k}=${v}`).join('  ')] })),
					save: null,
					remove: (row: Row): RedisEdit => ({ op: 'xdel', id: row.id }),
					add: (cells: string[]): RedisEdit => ({ op: 'xadd', fields: streamFields(cells[1]) }),
					addPlaceholders: ['', t('redis.streamFieldsPlaceholder')],
				};
			default:
				return null;
		}
	});
	/** `{"event":"login"}` or `event=login user=7`. */
	function streamFields(input: string): [string, string][] {
		const trimmed = input.trim();
		if (trimmed.startsWith('{')) {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			return Object.entries(parsed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
		}
		return trimmed
			.split(/\s+/)
			.filter(Boolean)
			.map(pair => {
				const cut = pair.indexOf('=');
				if (cut <= 0) throw new Error(t('redis.streamFieldsInvalid'));
				return [pair.slice(0, cut), pair.slice(cut + 1)] as [string, string];
			});
	}
	const pushEnd = ref<'head' | 'tail'>('tail');
	const paged = computed(() => value.value?.content.kind === 'list' || value.value?.content.kind === 'zset');

	const editing = ref<{ id: string; cells: string[] } | null>(null);
	const adding = ref<string[]>([]);
	function reset(): void {
		editing.value = null;
		adding.value = (table.value?.columns ?? []).map(() => '');
		text.value = original.value;
	}
	const startEdit = (row: Row): void => void (editing.value = { id: row.id, cells: [...row.cells] });
	async function saveEdit(row: Row): Promise<void> {
		const tbl = table.value;
		if (!tbl?.save || !editing.value) return;
		await change(tbl.save(row, editing.value.cells));
	}
	async function removeRow(row: Row): Promise<void> {
		if (table.value) await change(table.value.remove(row));
	}
	async function addRow(): Promise<void> {
		const tbl = table.value;
		if (!tbl) return;
		let edit: RedisEdit;
		try {
			edit = tbl.add(adding.value);
		} catch (err) {
			showToast((err as Error).message, 'error', 4000);
			return;
		}
		await change(edit);
	}
	const canAdd = computed(() => adding.value.some((v, i) => v.trim() !== '' && (table.value?.editable[i] || value.value?.content.kind === 'stream' || value.value?.content.kind === 'list')));
	async function page(delta: number): Promise<void> {
		offset.value = Math.max(0, offset.value + delta * PAGE);
		await load();
	}
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-5 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-if="gone" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('redis.gone', { key: keyName }) }}</div>

		<template v-else-if="value">
			<header class="shrink-0 border-b border-zinc-200 px-5 py-4">
				<div class="flex items-start gap-3">
					<div class="min-w-0 flex-1">
						<form v-if="renaming !== null" class="flex items-center gap-1.5" @submit.prevent="saveRename">
							<input ref="renameInput" v-model="renaming" class="input h-7 flex-1 font-mono" spellcheck="false" @keydown.esc.stop="renaming = null" />
							<button type="submit" class="icon-btn" :title="t('redis.save')"><Check class="size-3.5" /></button>
							<button type="button" class="icon-btn" :title="t('queue.cancel')" @click="renaming = null"><X class="size-3.5" /></button>
						</form>
						<h2 v-else class="group flex items-center gap-2 font-mono text-[13px] font-medium break-all text-zinc-900" data-selectable>
							{{ keyName }}
							<button v-if="writable" type="button" class="icon-btn opacity-0 group-hover:opacity-100" :title="t('redis.rename')" @click="startRename"><Pencil class="size-3" /></button>
						</h2>
						<p class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
							<span class="rounded px-1.5 py-0.5 text-[11px] font-medium" :class="redisTypeTone(value.type)">{{ redisTypeLabel(value.type) }}</span>
							<span>{{ size }}</span>
						</p>
					</div>
					<button v-if="writable" type="button" class="action danger" :disabled="busy" @click="removeKey"><Trash2 class="size-3.5" />{{ t('redis.delete') }}</button>
				</div>
				<div class="mt-3 flex items-center gap-2 text-xs">
					<span class="text-zinc-500">TTL</span>
					<form v-if="ttlEdit !== null" class="flex items-center gap-1.5" @submit.prevent="saveTtl">
						<input ref="ttlInput" v-model="ttlEdit" class="input h-7 w-40" :placeholder="t('redis.ttlPlaceholder')" spellcheck="false" @keydown.esc.stop="ttlEdit = null" />
						<button type="submit" class="icon-btn" :title="t('redis.save')"><Check class="size-3.5" /></button>
						<button type="button" class="icon-btn" :title="t('queue.cancel')" @click="ttlEdit = null"><X class="size-3.5" /></button>
						<span class="text-[11px] text-zinc-400">{{ t('redis.ttlHint') }}</span>
					</form>
					<button v-else type="button" class="rounded px-1.5 py-0.5 text-zinc-800 hover:bg-zinc-100 disabled:hover:bg-transparent" :disabled="!writable" :title="writable ? t('redis.ttlEdit') : undefined" @click="startTtl">
						{{ value.ttl === null ? t('redis.noExpiry') : ttlText(value.ttl) }}
					</button>
				</div>
			</header>

			<!-- Strings and JSON: the text itself. -->
			<div v-if="value.content.kind === 'string' || value.content.kind === 'json'" class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
				<textarea v-model="text" class="input min-h-40 flex-1 resize-none py-2 font-mono leading-relaxed" spellcheck="false" :readonly="!writable" @keydown.meta.enter.prevent="textDirty && saveText()" />
				<div v-if="writable && textDirty" class="flex items-center justify-end gap-2">
					<button type="button" class="action" @click="text = original">{{ t('redis.discard') }}</button>
					<button type="button" class="submit" :disabled="busy" @click="saveText"
						>{{ t('redis.save') }} <kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd></button
					>
				</div>
				<ValueDecoder v-if="value.content.kind === 'string' && decodable(original)" :value="original" :editable="writable" @save="saveDecoded" />
			</div>

			<!-- Collections: one row per element. -->
			<div v-else-if="table" class="flex min-h-0 flex-1 flex-col">
				<div v-if="value.content.kind === 'stream' && value.content.groups.length" class="shrink-0 border-b border-zinc-200 px-5 py-3 text-xs">
					<p class="mb-1.5 font-medium text-zinc-500">{{ t('redis.groups') }}</p>
					<p v-for="g in value.content.groups" :key="g.name" class="flex gap-3 text-zinc-700">
						<span class="font-mono">{{ g.name }}</span>
						<span class="text-zinc-400">{{ t('redis.groupInfo', { consumers: g.consumers, pending: g.pending, last: g.lastDelivered }) }}</span>
					</p>
				</div>
				<div class="min-h-0 flex-1 overflow-y-auto">
					<table class="w-full table-fixed text-xs">
						<thead class="sticky top-0 z-10 bg-zinc-50 text-left text-[11px] text-zinc-500">
							<tr>
								<th v-for="(col, i) in table.columns" :key="col" class="border-b border-zinc-200 px-3 py-1.5 font-medium" :class="i === 0 && table.columns.length > 1 ? (col === '#' ? 'w-16' : 'w-1/3') : ''">{{ col }}</th>
								<th class="w-16 border-b border-zinc-200" />
							</tr>
						</thead>
						<tbody>
							<tr v-for="row in table.rows" :key="row.id" class="group border-b border-zinc-100 align-top hover:bg-zinc-50" @dblclick="writable && table.save && startEdit(row)">
								<template v-if="editing?.id === row.id">
									<td v-for="(_cell, i) in row.cells" :key="i" class="px-2 py-1">
										<input v-if="table.editable[i]" v-model="editing.cells[i]" class="input h-7 w-full font-mono" spellcheck="false" @keydown.enter.prevent="saveEdit(row)" @keydown.esc.stop="editing = null" />
										<span v-else class="block px-1 py-1.5 font-mono text-zinc-400">{{ row.cells[i] }}</span>
									</td>
									<td class="px-1 py-1 whitespace-nowrap">
										<button type="button" class="icon-btn" :title="t('redis.save')" :disabled="busy" @click="saveEdit(row)"><Check class="size-3.5" /></button>
										<button type="button" class="icon-btn" :title="t('queue.cancel')" @click="editing = null"><X class="size-3.5" /></button>
									</td>
								</template>
								<template v-else>
									<td v-for="(cell, i) in row.cells" :key="i" class="px-3 py-1.5 font-mono break-all" :class="i === 0 && table.columns[0] === '#' ? 'text-zinc-400' : 'text-zinc-800'" data-selectable>{{ cell }}</td>
									<td class="px-1 py-1 whitespace-nowrap opacity-0 group-hover:opacity-100">
										<button v-if="writable && table.save" type="button" class="icon-btn" :title="t('redis.edit')" @click="startEdit(row)"><Pencil class="size-3" /></button>
										<button v-if="writable" type="button" class="icon-btn hover:text-rose-600" :title="t('redis.removeElement')" :disabled="busy" @click="removeRow(row)"><Trash2 class="size-3" /></button>
									</td>
								</template>
							</tr>
							<tr v-if="!table.rows.length">
								<td :colspan="table.columns.length + 1" class="px-3 py-6 text-center text-zinc-400">{{ t('redis.empty') }}</td>
							</tr>
						</tbody>
					</table>
				</div>
				<form v-if="writable" class="flex shrink-0 items-center gap-2 border-t border-zinc-200 px-3 py-2" @submit.prevent="addRow">
					<template v-for="(placeholder, i) in table.addPlaceholders" :key="i">
						<input v-if="placeholder" v-model="adding[i]" class="input h-7 min-w-0 font-mono" :class="i === 0 && table.columns.length > 1 ? 'w-1/3' : 'flex-1'" :placeholder="placeholder" spellcheck="false" />
					</template>
					<select v-if="value.content.kind === 'list'" v-model="pushEnd" class="input h-7 w-28 shrink-0" :aria-label="t('redis.pushEnd')">
						<option value="tail">{{ t('redis.tail') }}</option>
						<option value="head">{{ t('redis.head') }}</option>
					</select>
					<button type="submit" class="action shrink-0" :disabled="busy || !canAdd"><Plus class="size-3.5" />{{ t('redis.add') }}</button>
				</form>
				<div class="flex h-8 shrink-0 items-center justify-between border-t border-zinc-200 px-4 text-[11px] text-zinc-500">
					<span>{{ t('redis.shown', { n: table.rows.length, total: value.length.toLocaleString(locale) }) }}</span>
					<span v-if="paged" class="flex items-center gap-3">
						<button type="button" class="hover:text-zinc-900 disabled:opacity-40" :disabled="offset === 0 || loading" @click="page(-1)">{{ t('redis.previous') }}</button>
						<button type="button" class="hover:text-zinc-900 disabled:opacity-40" :disabled="offset + table.rows.length >= value.length || loading" @click="page(1)">{{ t('redis.next') }}</button>
					</span>
				</div>
			</div>

			<div v-else class="grid flex-1 place-items-center px-8 text-center text-xs text-zinc-400">{{ t('redis.unsupported', { type: value.type }) }}</div>
		</template>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.input {
		@apply rounded-md border border-zinc-200 bg-white px-2 text-xs text-zinc-900 outline-none placeholder:text-zinc-400 focus:border-zinc-400;
	}
	.icon-btn {
		@apply inline-grid size-6 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.action.danger {
		@apply text-rose-600 hover:border-rose-200 hover:text-rose-700;
	}
	.submit {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
