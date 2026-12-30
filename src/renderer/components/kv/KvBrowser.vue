<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Folder, KeyRound, Plus, RefreshCw, Search, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { KV_ALL, kvIsTree, kvPrefixOf, kvScopeOf, memcachedKeyValid, type KvList, type KvValue } from '../../../shared/kvStore';
	import { isProtected } from '../../composables/useEnvironments';
	import { useWriteSafety } from '../../composables/useWriteSafety';
	import { showToast } from '../../composables/useToast';
	import { formatBytes, formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import { ask } from '../query/writeGuard';
	import { ttlText } from '../data/redisFormat';
	import KvKeyDetail from './KvKeyDetail.vue';
	import { parseTtl } from './kvFormat';

	/**
	 * The keys of a key/value store (Memcached, etcd, Consul) beside the chosen key. etcd and Consul:
	 * one level of the `/` tree at a time, with its folders, and a search below the current folder.
	 * Memcached: every key, searched by part of the name. New keys and deleting a whole folder (counted
	 * first, asked like the console's writes) on writable connections.
	 */
	/** `schema`: Consul's datacenter, partition and namespace as a schema name (see kvScopeName); plain `keys` elsewhere. */
	const props = defineProps<{ connection: Connection; table: string; schema?: string }>();
	const { t } = useI18n();
	const { settings } = useWriteSafety();
	const api = (request: Parameters<typeof window.api.connections.kv>[1]) => {
		const scope = kvScopeOf(props.schema);
		return window.api.connections.kv(props.connection.id, scope ? { ...request, scope } : request);
	};
	const engine = computed(() => props.connection.engine);
	const tree = computed(() => kvIsTree(engine.value));
	const writable = computed(() => !props.connection.readOnly);
	const root = computed(() => kvPrefixOf(props.table));

	// ---- where we are ----
	const prefix = ref<string>(root.value);
	const search = ref<string>('');
	/** The search the list shows (the field may hold a newer one). */
	const searched = ref<string>('');
	const list = ref<KvList | null>(null);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const selected = ref<string | null>(null);
	const creating = ref<boolean>(false);

	async function load(): Promise<void> {
		loading.value = true;
		const at = prefix.value;
		const term = search.value.trim();
		try {
			const result = await api({ op: 'list', prefix: at, search: term, tree: tree.value });
			if (at !== prefix.value || result.op !== 'list') return;
			list.value = result.list;
			searched.value = term;
			error.value = '';
			if (selected.value !== null && !result.list.keys.some(k => k.key === selected.value)) selected.value = null;
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(
		() => [props.connection.id, props.schema, props.table],
		() => {
			prefix.value = root.value;
			search.value = '';
			selected.value = null;
			creating.value = false;
			list.value = null;
			void load();
		},
		{ immediate: true },
	);
	const detail = ref<InstanceType<typeof KvKeyDetail> | null>(null);
	defineExpose({
		refresh: async (): Promise<void> => {
			await load();
			await detail.value?.reload();
		},
	});

	function openFolder(next: string): void {
		prefix.value = next;
		search.value = '';
		selected.value = null;
		list.value = null;
		void load();
	}
	/** The way from the table's own prefix down to the current folder, one crumb per `/`. */
	const crumbs = computed(() => {
		const out: { prefix: string; label: string }[] = [];
		const p = prefix.value;
		let from = root.value.length;
		for (let i = Math.max(from, 1); i < p.length; i++) {
			if (p[i] !== '/') continue;
			out.push({ prefix: p.slice(0, i + 1), label: p.slice(from, i + 1) });
			from = i + 1;
		}
		return out;
	});
	const rootLabel = computed(() => (props.table === KV_ALL ? t('explorer.allKeys') : props.table));
	/** A key or folder without the current folder's prefix. */
	const rest = (name: string): string => (name.startsWith(prefix.value) && name !== prefix.value ? name.slice(prefix.value.length) : name);
	const clearSearch = (): void => {
		search.value = '';
		void load();
	};

	function changed(key: string | null, value: KvValue | null): void {
		if (!list.value) return;
		const at = list.value.keys.findIndex(k => k.key === selected.value);
		if (key === null) {
			if (at >= 0) list.value.keys.splice(at, 1);
			selected.value = list.value.keys[Math.min(at, list.value.keys.length - 1)]?.key ?? null;
			return;
		}
		if (at >= 0 && value) list.value.keys[at] = { ...list.value.keys[at], ttl: value.ttl, size: value.bytes };
	}

	// ---- a new key ----
	const draft = ref<{ key: string; value: string; ttl: string; flags: string }>({ key: '', value: '', ttl: '', flags: '' });
	const hasTtl = computed(() => engine.value !== 'consul');
	const hasFlags = computed(() => engine.value !== 'etcd');
	function startCreate(): void {
		draft.value = { key: prefix.value, value: '', ttl: '', flags: '' };
		creating.value = true;
		selected.value = null;
	}
	const keyProblem = computed(() => {
		const key = draft.value.key.trim();
		if (!key) return '';
		if (engine.value === 'memcached' && !memcachedKeyValid(key)) return t('kvstore.badMemcachedKey');
		if (engine.value === 'consul' && key.startsWith('/')) return t('kvstore.badConsulKey');
		return '';
	});
	const saving = ref<boolean>(false);
	async function create(): Promise<void> {
		const d = draft.value;
		const key = d.key.trim();
		if (!key || keyProblem.value || saving.value) return;
		const ttl = hasTtl.value ? parseTtl(d.ttl) : null;
		if (ttl === undefined) return showToast(t('kvstore.badTtl'), 'error', 4000);
		const flags = hasFlags.value && d.flags.trim() ? Number(d.flags.trim()) : undefined;
		if (flags !== undefined && (!/^\d+$/.test(d.flags.trim()) || flags > 4_294_967_295)) return showToast(t('kvstore.badFlags'), 'error', 4000);
		if (isProtected(props.connection)) {
			const ok = await ask({ connection: props.connection, protectedEnv: true, writes: 1, risks: [], threshold: settings.value.rowThreshold, transaction: false, typeName: false });
			if (!ok) return;
		}
		saving.value = true;
		try {
			await api({ op: 'put', key, value: d.value, ttl, ...(flags !== undefined ? { flags } : {}), onlyNew: true });
			showToast(t('kvstore.created', { key }), 'success', 2500);
			creating.value = false;
			await load();
			selected.value = key;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			saving.value = false;
		}
	}

	// ---- deleting a folder ----
	const deleting = ref<boolean>(false);
	async function deleteFolder(): Promise<void> {
		const p = prefix.value;
		if (!p || deleting.value) return;
		deleting.value = true;
		try {
			const counted = await api({ op: 'count', prefix: p });
			if (counted.op !== 'count') return;
			const n = counted.count;
			if (n === 0) return showToast(t('kvstore.folderEmpty', { prefix: p }), 'success', 3000);
			const threshold = settings.value.rowThreshold;
			const ok = await ask({
				connection: props.connection,
				protectedEnv: isProtected(props.connection),
				writes: 1,
				risks: [{ sql: t('kvstore.safety.deletePrefixSql', { prefix: p }), check: { kind: 'delete', unfiltered: true, dml: false, lang: 'kv', op: 'deletePrefix', target: p, unit: 'key' }, rows: n, unfiltered: true, large: n > threshold }],
				threshold,
				transaction: false,
				typeName: isProtected(props.connection),
			});
			if (!ok) return;
			const result = await api({ op: 'deletePrefix', prefix: p, expected: n });
			showToast(t('kvstore.folderDeleted', { prefix: p, n: formatCount(result.op === 'deletePrefix' ? result.deleted : n) }), 'success', 3000);
			// Back up to the folder above (the deleted one is gone).
			const up = crumbs.value.length > 1 ? crumbs.value[crumbs.value.length - 2].prefix : root.value;
			openFolder(up === p ? root.value : up);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			deleting.value = false;
		}
	}
	const canDeleteFolder = computed(() => writable.value && tree.value && !!prefix.value && !searched.value);
	const summary = computed(() => {
		const l = list.value;
		if (!l) return '';
		const n = l.keys.length + l.folders.length;
		if (l.total !== null && !l.capped) return t('kvstore.keysN', { n: formatCount(l.total) }, l.total);
		return l.capped ? t('kvstore.firstN', { n: formatCount(n) }) : t('kvstore.shownN', { n: formatCount(n) }, n);
	});
</script>

<template>
	<div class="flex h-full min-h-0">
		<div class="flex w-[38%] max-w-lg min-w-64 shrink-0 flex-col border-r border-zinc-200">
			<form class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3 text-xs" @submit.prevent="load">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input
					v-model="search"
					class="h-full min-w-0 flex-1 bg-transparent font-mono text-zinc-900 outline-none placeholder:text-zinc-400"
					:placeholder="tree && prefix ? t('kvstore.searchBelow', { prefix }) : t('kvstore.searchKeys')"
					:aria-label="t('kvstore.search')"
					spellcheck="false"
				/>
				<button v-if="searched" type="button" class="tool" :title="t('data.clearFilter')" @click="clearSearch"><X class="size-3.5" /></button>
				<button type="submit" class="tool" :title="t('kvstore.refresh')"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<button v-if="writable" type="button" class="tool" :title="t('kvstore.newKey')" @click="startCreate"><Plus class="size-4" /></button>
			</form>
			<nav v-if="tree" class="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-zinc-200 px-2 text-xs whitespace-nowrap" :aria-label="t('kvstore.path')">
				<button type="button" class="crumb" :class="{ 'text-zinc-900': !crumbs.length }" @click="openFolder(root)">{{ rootLabel }}</button>
				<template v-for="c in crumbs" :key="c.prefix">
					<ChevronRight class="size-3 shrink-0 text-zinc-300" />
					<button type="button" class="crumb font-mono" :class="{ 'text-zinc-900': c.prefix === prefix }" @click="openFolder(c.prefix)">{{ c.label }}</button>
				</template>
				<button v-if="canDeleteFolder" type="button" class="tool ml-auto hover:text-rose-700" :disabled="deleting" :title="t('kvstore.deleteFolder', { prefix })" @click="deleteFolder"><Trash2 class="size-3.5" /></button>
			</nav>
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<p v-if="list?.partial" class="shrink-0 border-b border-zinc-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{{ t('kvstore.partial') }}</p>
			<ul class="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" :aria-label="t('kvstore.keys')">
				<li v-for="f in list?.folders ?? []" :key="f.prefix" role="option" :aria-selected="false" class="row hover:bg-zinc-50" @click="openFolder(f.prefix)">
					<Folder class="size-3.5 shrink-0 text-zinc-400" />
					<span class="min-w-0 flex-1 truncate font-mono text-zinc-900" :title="f.prefix">{{ rest(f.prefix) }}</span>
					<span v-if="f.count !== null" class="shrink-0 text-[11px] text-zinc-400 tabular-nums">{{ formatCount(f.count) }}</span>
					<ChevronRight class="size-3.5 shrink-0 text-zinc-300" />
				</li>
				<li
					v-for="row in list?.keys ?? []"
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
					<KeyRound class="size-3.5 shrink-0 text-zinc-400" />
					<span class="min-w-0 flex-1 truncate font-mono text-zinc-900" :title="row.key"
						><span v-if="!tree && !searched && prefix && row.key !== prefix" class="text-zinc-400">{{ prefix }}</span
						>{{ searched ? row.key : rest(row.key) }}</span
					>
					<span v-if="row.size !== null && row.size !== undefined" class="shrink-0 text-[11px] text-zinc-400 tabular-nums">{{ formatBytes(row.size) }}</span>
					<span v-if="row.ttl !== null && row.ttl !== undefined" class="shrink-0 text-[11px] text-amber-600 tabular-nums" :title="t('kvstore.expiresIn', { time: ttlText(row.ttl) })">{{ ttlText(row.ttl) }}</span>
				</li>
				<li v-if="list && !list.keys.length && !list.folders.length" class="px-4 py-8 text-center text-xs text-zinc-400">{{ searched ? t('kvstore.noMatches') : t('kvstore.noKeys') }}</li>
			</ul>
			<div class="flex h-9 shrink-0 items-center gap-3 border-t border-zinc-200 px-3 text-[11px] text-zinc-500 tabular-nums">
				<span class="truncate">{{ summary }}</span>
			</div>
		</div>

		<form v-if="creating" class="min-w-0 flex-1 overflow-y-auto px-5 py-4 text-xs" @submit.prevent="create">
			<h2 class="mb-4 text-[13px] font-semibold text-zinc-900">{{ t('kvstore.newKey') }}</h2>
			<div class="grid max-w-xl grid-cols-[7rem_1fr] items-center gap-x-3 gap-y-2.5">
				<label for="kv-new-key" class="text-zinc-500">{{ t('kvstore.key') }}</label>
				<input id="kv-new-key" v-model="draft.key" class="input font-mono" spellcheck="false" autofocus :aria-invalid="!!keyProblem" />
				<p v-if="keyProblem" class="col-start-2 -mt-1 text-[11px] text-rose-600">{{ keyProblem }}</p>
				<label for="kv-new-value" class="self-start pt-2 text-zinc-500">{{ t('kvstore.value') }}</label>
				<textarea id="kv-new-value" v-model="draft.value" class="input min-h-32 py-2 font-mono" spellcheck="false" />
				<template v-if="hasTtl">
					<label for="kv-new-ttl" class="text-zinc-500">TTL</label>
					<input id="kv-new-ttl" v-model="draft.ttl" class="input" :placeholder="engine === 'etcd' ? t('kvstore.leasePlaceholder') : t('kvstore.ttlPlaceholder')" spellcheck="false" />
				</template>
				<template v-if="hasFlags">
					<label for="kv-new-flags" class="text-zinc-500">{{ t('kvstore.flags') }}</label>
					<input id="kv-new-flags" v-model="draft.flags" class="input font-mono" inputmode="numeric" placeholder="0" spellcheck="false" />
				</template>
			</div>
			<div class="mt-5 flex max-w-xl justify-end gap-2">
				<button type="button" class="action" @click="creating = false">{{ t('kvstore.cancel') }}</button>
				<button type="submit" class="submit" :disabled="!draft.key.trim() || !!keyProblem || saving">{{ t('kvstore.create') }}</button>
			</div>
		</form>
		<div v-else-if="selected" class="min-w-0 flex-1">
			<KvKeyDetail ref="detail" :connection="connection" :schema="schema" :key-name="selected" @changed="changed" />
		</div>
		<div v-else class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('kvstore.pick') }}</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.crumb {
		@apply shrink-0 rounded px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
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
