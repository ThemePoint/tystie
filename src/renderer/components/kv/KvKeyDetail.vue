<script setup lang="ts">
	import { computed, nextTick, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, History, Pencil, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { kvScopeOf, type KvRevision, type KvValue } from '../../../shared/kvStore';
	import { isProtected } from '../../composables/useEnvironments';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { formatBytes, formatCount } from '../../format';
	import { shortcut } from '../../keys';
	import { cleanError } from '../query/useStatementRunner';
	import ValueDecoder from '../data/ValueDecoder.vue';
	import { decodable } from '../data/valueFormats';
	import { ttlText } from '../data/redisFormat';
	import { parseTtl } from './kvFormat';

	/**
	 * One key of a key/value store: its value as text (decoded below it when it is serialized or binary),
	 * what the store keeps about it (TTL, flags, revisions, lease, indexes, the lock's session) and, on
	 * writable connections, saving, a new TTL or flags, and deleting. etcd also shows earlier values.
	 */
	const props = defineProps<{ connection: Connection; keyName: string; schema?: string }>();
	/** `changed`: the key is different now (null: deleted). */
	const emit = defineEmits<{ changed: [key: string | null, value: KvValue | null] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const engine = computed(() => props.connection.engine);
	const writable = computed(() => !props.connection.readOnly);
	const api = (request: Parameters<typeof window.api.connections.kv>[1]) => {
		const scope = kvScopeOf(props.schema);
		return window.api.connections.kv(props.connection.id, scope ? { ...request, scope } : request);
	};

	// ---- reading ----
	const value = ref<KvValue | null>(null);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const gone = ref<boolean>(false);
	const text = ref<string>('');
	const original = computed(() => value.value?.value ?? '');
	const dirty = computed(() => text.value !== original.value);
	async function load(): Promise<void> {
		loading.value = true;
		const key = props.keyName;
		try {
			const result = await api({ op: 'get', key });
			if (key !== props.keyName || result.op !== 'get') return;
			value.value = result.value;
			gone.value = result.value === null;
			text.value = result.value?.value ?? '';
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	// etcd: earlier values, loaded on demand.
	const history = ref<{ revisions: KvRevision[]; compacted: boolean } | null>(null);
	const historyBusy = ref<boolean>(false);

	// ---- writing ----
	const busy = ref<boolean>(false);
	/** On protected connections every change is confirmed. */
	async function allowed(title: string, destructive: boolean): Promise<boolean> {
		if (!isProtected(props.connection) && !destructive) return true;
		return confirm({
			title,
			message: isProtected(props.connection) ? t('kvstore.protected', { name: props.connection.name }) : undefined,
			confirmLabel: destructive ? t('kvstore.delete') : t('kvstore.save'),
			cancelLabel: t('kvstore.cancel'),
			destructive,
			...(isProtected(props.connection) ? { typeToConfirm: props.connection.name, typeLabel: t('kvstore.typeName', { name: props.connection.name }) } : {}),
		});
	}
	async function put(patch: { value?: string; ttl?: number | null; flags?: number }, done: string): Promise<boolean> {
		if (!(await allowed(t('kvstore.saveTitle', { key: props.keyName }), false))) return false;
		busy.value = true;
		try {
			await api({ op: 'put', key: props.keyName, value: patch.value ?? original.value, ...('ttl' in patch ? { ttl: patch.ttl } : {}), ...(patch.flags !== undefined ? { flags: patch.flags } : {}) });
			showToast(done, 'success', 2500);
			await load();
			emit('changed', props.keyName, value.value);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return false;
		} finally {
			busy.value = false;
		}
	}
	const saveText = (): Promise<boolean> => put({ value: text.value }, t('kvstore.saved', { key: props.keyName }));
	const saveDecoded = async (next: string): Promise<void> => void (await put({ value: next }, t('kvstore.saved', { key: props.keyName })));
	async function removeKey(): Promise<void> {
		if (!(await allowed(t('kvstore.deleteTitle', { key: props.keyName }), true))) return;
		busy.value = true;
		try {
			await api({ op: 'delete', key: props.keyName });
			showToast(t('kvstore.deleted', { key: props.keyName }), 'success', 2500);
			emit('changed', null, null);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}

	// ---- TTL and flags, edited in place ----
	const editing = ref<{ what: 'ttl' | 'flags'; text: string } | null>(null);
	const editInput = ref<HTMLInputElement | null>(null);
	async function startEdit(what: 'ttl' | 'flags'): Promise<void> {
		const v = value.value;
		editing.value = { what, text: what === 'ttl' ? (v?.ttl ? String(v.ttl) : '') : String(v?.flags ?? 0) };
		await nextTick();
		editInput.value?.select();
	}
	async function saveEdit(): Promise<void> {
		const e = editing.value;
		if (!e) return;
		if (e.what === 'flags') {
			const flags = Number(e.text.trim());
			if (!/^\d+$/.test(e.text.trim()) || flags > 4_294_967_295) return showToast(t('kvstore.badFlags'), 'error', 4000);
			editing.value = null;
			await put({ flags }, t('kvstore.saved', { key: props.keyName }));
			return;
		}
		const ttl = parseTtl(e.text);
		if (ttl === undefined) return showToast(t('kvstore.badTtl'), 'error', 4000);
		editing.value = null;
		if (engine.value === 'memcached') {
			if (!(await allowed(t('kvstore.saveTitle', { key: props.keyName }), false))) return;
			try {
				await api({ op: 'touch', key: props.keyName, ttl: ttl ?? 0 });
				await load();
				emit('changed', props.keyName, value.value);
			} catch (err) {
				showToast(cleanError(err), 'error', 6000);
			}
		} else await put({ ttl }, t('kvstore.saved', { key: props.keyName }));
	}

	// ---- what the store keeps about the key ----
	interface Fact {
		label: string;
		value: string;
		edit?: 'ttl' | 'flags';
		mono?: boolean;
	}
	const facts = computed<Fact[]>(() => {
		const v = value.value;
		if (!v) return [];
		const out: Fact[] = [{ label: t('kvstore.size'), value: formatBytes(v.bytes) }];
		const ttl = v.ttl === null ? t('kvstore.noExpiry') : v.ttl === undefined ? t('kvstore.unknown') : ttlText(v.ttl);
		if (engine.value === 'memcached') {
			out.push({ label: 'TTL', value: ttl, edit: 'ttl' }, { label: t('kvstore.flags'), value: String(v.flags ?? 0), edit: 'flags', mono: true });
			if (v.cas) out.push({ label: 'CAS', value: v.cas, mono: true });
			if (v.slabClass !== undefined) out.push({ label: t('kvstore.slabClass'), value: String(v.slabClass) });
			if (v.lastAccess) out.push({ label: t('kvstore.lastAccess'), value: new Date(v.lastAccess).toLocaleString() });
			if (v.fetched !== undefined) out.push({ label: t('kvstore.fetched'), value: v.fetched ? t('kvstore.yes') : t('kvstore.no') });
		} else if (engine.value === 'etcd') {
			out.push(
				{ label: t('kvstore.version'), value: v.version ?? '', mono: true },
				{ label: t('kvstore.createRevision'), value: v.createRevision ?? '', mono: true },
				{ label: t('kvstore.modRevision'), value: v.modRevision ?? '', mono: true },
				{ label: t('kvstore.lease'), value: v.lease ? t('kvstore.leaseValue', { id: v.lease.id, ttl: ttlText(Math.max(0, v.lease.ttl)), granted: ttlText(v.lease.granted) }) : t('kvstore.noLease'), edit: 'ttl' },
			);
		} else {
			out.push(
				{ label: t('kvstore.flags'), value: String(v.flags ?? 0), edit: 'flags', mono: true },
				{ label: 'ModifyIndex', value: formatCount(v.modifyIndex ?? 0), mono: true },
				{ label: 'CreateIndex', value: formatCount(v.createIndex ?? 0), mono: true },
				{ label: 'LockIndex', value: formatCount(v.lockIndex ?? 0), mono: true },
				{ label: t('kvstore.lockedBy'), value: v.session ?? t('kvstore.notLocked'), mono: !!v.session },
			);
		}
		return out;
	});

	// ---- etcd: earlier values ----
	async function loadHistory(): Promise<void> {
		historyBusy.value = true;
		try {
			const result = await api({ op: 'history', key: props.keyName });
			if (result.op === 'history') history.value = { revisions: result.revisions, compacted: result.compacted };
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			historyBusy.value = false;
		}
	}

	// Last: the first run uses every state above.
	watch(
		() => [props.connection.id, props.schema, props.keyName],
		() => {
			history.value = null;
			editing.value = null;
			void load();
		},
		{ immediate: true },
	);
	defineExpose({ reload: load });
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-5 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-if="gone" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('kvstore.gone', { key: keyName }) }}</div>
		<template v-else-if="value">
			<header class="shrink-0 border-b border-zinc-200 px-5 py-4">
				<div class="flex items-start gap-3">
					<h2 class="min-w-0 flex-1 font-mono text-[13px] font-medium break-all text-zinc-900" data-selectable>{{ keyName }}</h2>
					<button v-if="writable" type="button" class="action danger" :disabled="busy" @click="removeKey"><Trash2 class="size-3.5" />{{ t('kvstore.delete') }}</button>
				</div>
				<dl class="mt-3 grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-x-4 gap-y-2 text-xs">
					<div v-for="fact in facts" :key="fact.label" class="min-w-0" :class="{ 'col-span-2': fact.label === t('kvstore.lease') || fact.label === t('kvstore.lockedBy') }">
						<dt class="text-[11px] text-zinc-500">{{ fact.label }}</dt>
						<dd v-if="editing && fact.edit === editing.what" class="mt-0.5">
							<form class="flex items-center gap-1" @submit.prevent="saveEdit">
								<input
									:ref="el => (editInput = el as HTMLInputElement | null)"
									v-model="editing.text"
									class="input h-7 w-32"
									:placeholder="fact.edit === 'ttl' ? t('kvstore.ttlPlaceholder') : '0'"
									:aria-label="fact.label"
									spellcheck="false"
									@keydown.esc.stop="editing = null"
								/>
								<button type="submit" class="icon-btn" :title="t('kvstore.save')"><Check class="size-3.5" /></button>
								<button type="button" class="icon-btn" :title="t('kvstore.cancel')" @click="editing = null"><X class="size-3.5" /></button>
							</form>
						</dd>
						<dd v-else class="group mt-0.5 flex min-w-0 items-center gap-1 text-zinc-800">
							<span class="truncate tabular-nums" :class="{ 'font-mono': fact.mono }" :title="fact.value" data-selectable>{{ fact.value }}</span>
							<button v-if="fact.edit && writable" type="button" class="icon-btn opacity-0 group-hover:opacity-100 focus-visible:opacity-100" :title="t('kvstore.change')" :disabled="busy" @click="startEdit(fact.edit)"
								><Pencil class="size-3"
							/></button>
						</dd>
					</div>
				</dl>
			</header>

			<div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
				<p v-if="value.truncated" class="text-xs text-amber-700">{{ t('kvstore.truncated', { size: formatBytes(value.bytes) }) }}</p>
				<textarea
					v-model="text"
					class="input min-h-40 flex-1 resize-none py-2 font-mono leading-relaxed"
					spellcheck="false"
					:readonly="!writable || value.truncated"
					:aria-label="t('kvstore.value')"
					@keydown.meta.enter.prevent="dirty && saveText()"
					@keydown.ctrl.enter.prevent="dirty && saveText()"
				/>
				<div v-if="writable && dirty" class="flex items-center justify-end gap-2">
					<button type="button" class="action" @click="text = original">{{ t('kvstore.discard') }}</button>
					<button type="button" class="submit" :disabled="busy" @click="saveText"
						>{{ t('kvstore.save') }} <kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd></button
					>
				</div>
				<ValueDecoder v-if="decodable(original)" :value="original" :editable="writable && !value.truncated" @save="saveDecoded" />

				<section v-if="engine === 'etcd'" class="mt-2">
					<button v-if="!history" type="button" class="action" :disabled="historyBusy" @click="loadHistory"><History class="size-3.5" />{{ t('kvstore.history') }}</button>
					<template v-else>
						<h3 class="mb-1.5 text-xs font-medium text-zinc-500">{{ t('kvstore.historyTitle') }}</h3>
						<p v-if="!history.revisions.length" class="text-xs text-zinc-400">{{ history.compacted ? t('kvstore.compacted') : t('kvstore.noHistory') }}</p>
						<ol v-else class="border-y border-zinc-200 text-xs">
							<li v-for="r in history.revisions" :key="r.modRevision" class="flex items-center gap-3 border-b border-zinc-900/[0.06] px-1 py-1.5 last:border-b-0">
								<span class="w-24 shrink-0 font-mono text-zinc-500 tabular-nums">{{ t('kvstore.revisionN', { n: r.modRevision }) }}</span>
								<span class="w-16 shrink-0 text-zinc-400 tabular-nums">v{{ r.version }}</span>
								<span class="min-w-0 flex-1 truncate font-mono text-zinc-800" :title="r.value" data-selectable>{{ r.value }}</span>
								<button v-if="writable" type="button" class="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click="text = r.value">{{ t('kvstore.useValue') }}</button>
							</li>
						</ol>
						<p v-if="history.compacted && history.revisions.length" class="mt-1 text-[11px] text-zinc-400">{{ t('kvstore.compacted') }}</p>
					</template>
				</section>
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
