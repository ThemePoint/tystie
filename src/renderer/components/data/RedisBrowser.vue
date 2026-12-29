<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, Search, X } from 'lucide-vue-next';
	import UiLayoutToggle from '../ui/UiLayoutToggle.vue';
	import { useLayout } from '../../composables/useLayout';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import type { Connection } from '../../../shared/ipc';
	import { REDIS_TYPES, type RedisKeyList, type RedisKeyRow, type RedisKeyValue, type RedisType } from '../../../shared/redisBrowser';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import UiPager from '../ui/UiPager.vue';
	import RedisKeyDetail from './RedisKeyDetail.vue';
	import { redisTypeLabel, redisTypeShort, redisTypeTone, ttlText } from './redisFormat';

	/**
	 * Redis keys of a group (`user:*`, or all of a database): the keys with type and TTL on the left,
	 * filtered by a glob pattern, the chosen key in an editor that fits its type on the right.
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string }>();
	const { t } = useI18n();

	const db = computed(() => Number(/^db(\d+)$/.exec(props.schema)?.[1] ?? 0));
	/** The group's prefix (`user:` of `user:*`): new keys start with it, the list shows it dimmed. */
	const prefix = computed(() => (props.table.endsWith('*') ? props.table.slice(0, -1).replace(/\\(.)/g, '$1') : ''));

	// ---- list or gallery ----
	const layout = useLayout('redis');
	const gallery = computed(() => layout.value === 'gallery');
	/** Gallery cards carry a preview each: fewer per page. */
	const GALLERY_PAGE = 60;
	watch(layout, () => {
		offset.value = 0;
		if (gallery.value) selected.value = null;
		creating.value = false;
		void load();
	});
	const root = ref<HTMLElement | null>(null);
	const panel = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('redisKey', root);
	const closePanel = (): void => {
		selected.value = null;
		creating.value = false;
	};
	useEscapeClose(panel, () => gallery.value && closePanel());
	const sizeText = (row: RedisKeyRow): string => (row.size === null || row.size === undefined ? '' : t(row.type === 'string' ? 'redis.bytes' : 'redis.entries', { n: row.size.toLocaleString() }, row.size));

	// ---- keys ----
	const PAGE = 200;
	const pattern = ref<string>(props.table);
	const keys = ref<RedisKeyRow[]>([]);
	const total = ref<number>(0);
	const complete = ref<boolean>(true);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const selected = ref<string | null>(null);
	/** The form for a new key replaces the detail while it is open. */
	const creating = ref<boolean>(false);

	/** First key of the page shown. */
	const offset = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		try {
			const result = (await window.api.connections.redis(props.connection.id, {
				op: 'keys',
				db: db.value,
				pattern: pattern.value.trim() || props.table,
				offset: offset.value,
				limit: gallery.value ? GALLERY_PAGE : PAGE,
				preview: gallery.value,
			})) as RedisKeyList;
			keys.value = result.keys;
			total.value = result.total;
			complete.value = result.complete;
			error.value = '';
			// The list always shows a key; the gallery only when one was opened.
			if (selected.value !== null && !keys.value.some(k => k.key === selected.value)) selected.value = null;
			if (selected.value === null && !gallery.value) selected.value = keys.value[0]?.key ?? null;
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(
		() => [props.connection.id, props.schema, props.table],
		() => {
			pattern.value = props.table;
			offset.value = 0;
			selected.value = null;
			creating.value = false;
			void load();
		},
		{ immediate: true },
	);
	const detail = ref<InstanceType<typeof RedisKeyDetail> | null>(null);
	defineExpose({
		refresh: async (): Promise<void> => {
			await load();
			await detail.value?.reload();
		},
	});
	function goTo(next: number): void {
		offset.value = next;
		void load();
	}
	/** A new pattern starts on the first page. */
	function search(): void {
		offset.value = 0;
		void load();
	}
	const clearFilter = (): void => {
		offset.value = 0;
		pattern.value = props.table;
		void load();
	};

	/** A change in the detail: keep the row's TTL and type, or drop / rename it. */
	function changed(key: string | null, value: RedisKeyValue | null): void {
		const at = keys.value.findIndex(k => k.key === selected.value);
		if (key === null) {
			if (at >= 0) keys.value.splice(at, 1);
			total.value = Math.max(0, total.value - 1);
			selected.value = keys.value[Math.min(at, keys.value.length - 1)]?.key ?? null;
			return;
		}
		const row = { key, type: value?.type ?? 'none', ttl: value?.ttl ?? null };
		if (at >= 0) keys.value[at] = row;
		selected.value = key;
	}

	// ---- a new key ----
	const draft = ref<{ key: string; type: RedisType; field: string; value: string; score: string; ttl: string }>({ key: '', type: 'string', field: '', value: '', score: '0', ttl: '' });
	const typeOptions = REDIS_TYPES.map(type => ({ value: type, label: redisTypeLabel(type) }));
	function startCreate(): void {
		draft.value = { key: prefix.value, type: 'string', field: '', value: '', score: '0', ttl: '' };
		creating.value = true;
	}
	const fieldLabel = computed(() => (draft.value.type === 'hash' ? t('redis.field') : draft.value.type === 'stream' ? t('redis.streamField') : ''));
	async function create(): Promise<void> {
		const d = draft.value;
		try {
			await window.api.connections.redis(props.connection.id, {
				op: 'edit',
				db: db.value,
				key: d.key.trim(),
				edit: { op: 'create', type: d.type, value: d.value, field: d.field || undefined, score: Number(d.score) || 0, ttl: d.ttl },
			});
			showToast(t('redis.created', { key: d.key.trim() }));
			creating.value = false;
			selected.value = d.key.trim();
			await load();
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
	}
	const writable = computed(() => !props.connection.readOnly);

	/** The key without the group's prefix, which is shown dimmed. */
	const rest = (key: string): string => (prefix.value && key.startsWith(prefix.value) ? key.slice(prefix.value.length) : key);
</script>

<template>
	<div ref="root" class="relative flex h-full min-h-0">
		<!-- Keys: a list beside the chosen key, or a gallery of cards with the chosen key over it -->
		<div class="flex shrink-0 flex-col" :class="gallery ? 'min-w-0 flex-1' : 'w-[38%] max-w-lg min-w-64 border-r border-zinc-200'">
			<form class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3 text-xs" @submit.prevent="search">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input v-model="pattern" class="h-full min-w-0 flex-1 bg-transparent font-mono text-zinc-900 outline-none placeholder:text-zinc-400" :placeholder="t('redis.patternPlaceholder')" :aria-label="t('redis.pattern')" spellcheck="false" />
				<button v-if="pattern !== table" type="button" class="grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('data.clearFilter')" @click="clearFilter"
					><X class="size-3.5"
				/></button>
				<button v-if="writable" type="button" class="grid size-6 shrink-0 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :title="t('redis.newKey')" @click="startCreate"><Plus class="size-4" /></button>
			</form>
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<div v-if="gallery" class="min-h-0 flex-1 overflow-y-auto bg-zinc-50 p-3">
				<div class="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2.5">
					<button
						v-for="row in keys"
						:key="row.key"
						type="button"
						class="flex flex-col overflow-hidden rounded-lg border bg-white text-left text-xs transition-colors"
						:class="row.key === selected && !creating ? 'border-zinc-500 ring-1 ring-zinc-500/20' : 'border-zinc-200 hover:border-zinc-300'"
						@click="
							selected = selected === row.key ? null : row.key;
							creating = false;
						"
					>
						<span class="flex h-9 w-full shrink-0 items-center gap-2 border-b border-zinc-100 px-3">
							<span class="w-10 shrink-0 rounded py-0.5 text-center text-[9px] font-semibold tracking-wide" :class="redisTypeTone(row.type)">{{ redisTypeShort(row.type) }}</span>
							<span class="min-w-0 flex-1 truncate font-mono" :title="row.key"
								><span class="text-zinc-400">{{ row.key.length > rest(row.key).length ? prefix : '' }}</span
								><span class="text-zinc-900">{{ rest(row.key) }}</span></span
							>
						</span>
						<span class="mx-3 my-2 line-clamp-3 shrink-0 font-mono text-[11px] leading-relaxed break-all text-zinc-600">{{ row.preview || '—' }}</span>
						<span class="mt-auto flex w-full items-center gap-2 px-3 pb-2 text-[11px] text-zinc-400">
							<span>{{ sizeText(row) }}</span>
							<span v-if="row.ttl !== null" class="ml-auto text-amber-600 tabular-nums" :title="t('redis.expiresIn', { time: ttlText(row.ttl) })">{{ ttlText(row.ttl) }}</span>
						</span>
					</button>
				</div>
				<p v-if="!keys.length && !loading" class="px-4 py-8 text-center text-xs text-zinc-400">{{ t('redis.noKeys') }}</p>
			</div>
			<ul v-else class="min-h-0 flex-1 overflow-y-auto py-1" role="listbox" :aria-label="t('redis.keys')">
				<li
					v-for="row in keys"
					:key="row.key"
					role="option"
					:aria-selected="row.key === selected && !creating"
					class="mx-1 flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-xs"
					:class="row.key === selected && !creating ? 'bg-zinc-100' : 'hover:bg-zinc-50'"
					@click="
						selected = row.key;
						creating = false;
					"
				>
					<span class="w-10 shrink-0 rounded py-0.5 text-center text-[9px] font-semibold tracking-wide" :class="redisTypeTone(row.type)">{{ redisTypeShort(row.type) }}</span>
					<span class="min-w-0 flex-1 truncate font-mono" :title="row.key"
						><span class="text-zinc-400">{{ row.key.length > rest(row.key).length ? prefix : '' }}</span
						><span class="text-zinc-900">{{ rest(row.key) }}</span></span
					>
					<span v-if="row.ttl !== null" class="shrink-0 text-[11px] text-amber-600 tabular-nums" :title="t('redis.expiresIn', { time: ttlText(row.ttl) })">{{ ttlText(row.ttl) }}</span>
				</li>
				<li v-if="!keys.length && !loading" class="px-4 py-8 text-center text-xs text-zinc-400">{{ t('redis.noKeys') }}</li>
			</ul>
			<div class="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-zinc-200 px-3 text-[11px] text-zinc-500">
				<UiLayoutToggle v-model="layout" />
				<UiPager :offset="offset" :shown="keys.length" :page-size="gallery ? GALLERY_PAGE : PAGE" :total="total" :at-least="!complete" :loading="loading" @go="goTo" />
			</div>
		</div>

		<template v-if="!gallery">
			<!-- New key -->
			<form v-if="creating" class="min-w-0 flex-1 overflow-y-auto px-5 py-4 text-xs" @submit.prevent="create">
				<h2 class="mb-4 text-[13px] font-semibold text-zinc-900">{{ t('redis.newKey') }}</h2>
				<div class="grid max-w-xl grid-cols-[7rem_1fr] items-center gap-x-3 gap-y-2.5">
					<label for="redis-new-key" class="text-zinc-500">{{ t('redis.key') }}</label>
					<input id="redis-new-key" v-model="draft.key" class="input font-mono" spellcheck="false" autofocus />
					<span class="text-zinc-500">{{ t('redis.type') }}</span>
					<UiSelect v-model="draft.type" :options="typeOptions" :label="t('redis.type')" block />
					<template v-if="fieldLabel">
						<label for="redis-new-field" class="text-zinc-500">{{ fieldLabel }}</label>
						<input id="redis-new-field" v-model="draft.field" class="input font-mono" spellcheck="false" />
					</template>
					<template v-if="draft.type === 'zset'">
						<label for="redis-new-score" class="text-zinc-500">{{ t('redis.score') }}</label>
						<input id="redis-new-score" v-model="draft.score" class="input font-mono" inputmode="decimal" />
					</template>
					<label for="redis-new-value" class="self-start pt-2 text-zinc-500">{{ draft.type === 'set' || draft.type === 'zset' ? t('redis.member') : t('redis.value') }}</label>
					<textarea id="redis-new-value" v-model="draft.value" class="input min-h-24 py-2 font-mono" spellcheck="false" :placeholder="draft.type === 'ReJSON-RL' ? '{}' : ''" />
					<label for="redis-new-ttl" class="text-zinc-500">TTL</label>
					<input id="redis-new-ttl" v-model="draft.ttl" class="input" :placeholder="t('redis.ttlPlaceholder')" spellcheck="false" />
				</div>
				<div class="mt-5 flex max-w-xl justify-end gap-2">
					<button type="button" class="action" @click="creating = false">{{ t('queue.cancel') }}</button>
					<button type="submit" class="submit" :disabled="!draft.key.trim()">{{ t('redis.create') }}</button>
				</div>
			</form>
			<!-- The chosen key -->
			<div v-else-if="selected" class="min-w-0 flex-1">
				<RedisKeyDetail ref="detail" :connection="connection" :db="db" :key-name="selected" @changed="changed" />
			</div>
			<div v-else class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('redis.pick') }}</div>
		</template>
		<aside v-else-if="creating || selected" ref="panel" class="side-panel" :style="{ width: `${panelSize.width.value}px` }">
			<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('data.record.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
			<div class="flex h-8 shrink-0 items-center justify-end border-b border-zinc-100 px-1.5">
				<button type="button" class="grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('documents.panel.close')" @click="closePanel"><X class="size-3.5" /></button>
			</div>
			<!-- New key -->
			<form v-if="creating" class="min-h-0 min-w-0 flex-1 overflow-y-auto px-5 py-4 text-xs" @submit.prevent="create">
				<h2 class="mb-4 text-[13px] font-semibold text-zinc-900">{{ t('redis.newKey') }}</h2>
				<div class="grid max-w-xl grid-cols-[7rem_1fr] items-center gap-x-3 gap-y-2.5">
					<label for="redis-new-key" class="text-zinc-500">{{ t('redis.key') }}</label>
					<input id="redis-new-key" v-model="draft.key" class="input font-mono" spellcheck="false" autofocus />
					<span class="text-zinc-500">{{ t('redis.type') }}</span>
					<UiSelect v-model="draft.type" :options="typeOptions" :label="t('redis.type')" block />
					<template v-if="fieldLabel">
						<label for="redis-new-field" class="text-zinc-500">{{ fieldLabel }}</label>
						<input id="redis-new-field" v-model="draft.field" class="input font-mono" spellcheck="false" />
					</template>
					<template v-if="draft.type === 'zset'">
						<label for="redis-new-score" class="text-zinc-500">{{ t('redis.score') }}</label>
						<input id="redis-new-score" v-model="draft.score" class="input font-mono" inputmode="decimal" />
					</template>
					<label for="redis-new-value" class="self-start pt-2 text-zinc-500">{{ draft.type === 'set' || draft.type === 'zset' ? t('redis.member') : t('redis.value') }}</label>
					<textarea id="redis-new-value" v-model="draft.value" class="input min-h-24 py-2 font-mono" spellcheck="false" :placeholder="draft.type === 'ReJSON-RL' ? '{}' : ''" />
					<label for="redis-new-ttl" class="text-zinc-500">TTL</label>
					<input id="redis-new-ttl" v-model="draft.ttl" class="input" :placeholder="t('redis.ttlPlaceholder')" spellcheck="false" />
				</div>
				<div class="mt-5 flex max-w-xl justify-end gap-2">
					<button type="button" class="action" @click="creating = false">{{ t('queue.cancel') }}</button>
					<button type="submit" class="submit" :disabled="!draft.key.trim()">{{ t('redis.create') }}</button>
				</div>
			</form>
			<!-- The chosen key -->
			<div v-else-if="selected" class="flex min-h-0 min-w-0 flex-1 flex-col">
				<RedisKeyDetail ref="detail" :connection="connection" :db="db" :key-name="selected" @changed="changed" />
			</div>
		</aside>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* Gallery: the chosen key lies over the cards on the right, above the pager. */
	.side-panel {
		@apply absolute top-0 right-0 bottom-9 z-20 flex flex-col border-b border-l border-zinc-200 bg-white shadow-[-8px_0_24px_-12px_rgb(0_0_0/0.18)];
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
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
