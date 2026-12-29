<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Loader2, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { KV_KEY, NATS_PUBLISH_MAX_BYTES, SUBJECT, type NatsKvEntry, type NatsKvRow } from '../../../shared/nats';
	import { formatBytes, formatCount } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { formatStamp, payloadSummary, payloadView } from '../kafka/kafkaFormat';
	import { ageText, useNatsConfirm } from './natsFormat';

	/**
	 * A key/value bucket, like the Redis key browser: its keys (filtered with a subject pattern), the
	 * picked key's value and history, and putting, editing and deleting keys on writable connections.
	 * Editing happens here in the panel, not in a dialog.
	 */
	const props = defineProps<{ connection: Connection; bucket: string; row: NatsKvRow | null }>();
	const emit = defineEmits<{ changed: []; close: [] }>();
	const { t } = useI18n();
	const ask = useNatsConfirm(() => props.connection);
	const writable = computed(() => !props.connection.readOnly);

	// ---- keys ----
	const filter = ref<string>('');
	const keys = ref<string[] | null>(null);
	const capped = ref<boolean>(false);
	const keysBusy = ref<boolean>(false);
	const keysError = ref<string>('');
	const filterValid = computed(() => !filter.value.trim() || SUBJECT.test(filter.value.trim()));
	async function loadKeys(): Promise<void> {
		if (!filterValid.value) return;
		keysBusy.value = true;
		const bucket = props.bucket;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'kvKeys', bucket, filter: filter.value.trim() || null });
			if (result.op === 'kvKeys' && bucket === props.bucket) {
				keys.value = result.keys;
				capped.value = result.capped;
			}
			keysError.value = '';
		} catch (err) {
			keysError.value = cleanError(err);
		} finally {
			keysBusy.value = false;
		}
	}

	// ---- the picked key ----
	const selected = ref<string | null>(null);
	const entry = ref<NatsKvEntry | null>(null);
	const history = ref<NatsKvEntry[]>([]);
	const entryBusy = ref<boolean>(false);
	const openRevision = ref<number | null>(null);
	async function loadEntry(): Promise<void> {
		const key = selected.value;
		if (!key) return;
		entryBusy.value = true;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'kvGet', bucket: props.bucket, key });
			if (result.op === 'kvGet' && key === selected.value) {
				entry.value = result.entry;
				history.value = result.history;
			}
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			entryBusy.value = false;
		}
	}
	function choose(key: string): void {
		editing.value = null;
		if (selected.value === key) return;
		selected.value = key;
		entry.value = null;
		history.value = [];
		openRevision.value = null;
		void loadEntry();
	}
	const live = computed(() => (entry.value && entry.value.operation === 'PUT' ? entry.value : null));
	const view = computed(() => (live.value?.payload ? payloadView(live.value.payload) : null));

	// ---- put / edit / delete ----
	/** The open editor: a new key (key editable) or the picked key's value. */
	const editing = ref<{ isNew: boolean; key: string; value: string } | null>(null);
	function startNew(): void {
		editing.value = { isNew: true, key: '', value: '' };
	}
	function startEdit(): void {
		if (!selected.value) return;
		const p = live.value?.payload;
		editing.value = { isNew: false, key: selected.value, value: p && p.encoding === 'utf8' && !p.truncated ? p.text : '' };
	}
	const keyError = computed(() => {
		const key = editing.value?.key.trim() ?? '';
		if (!key) return '';
		return KV_KEY.test(key) && !key.startsWith('.') && !key.endsWith('.') ? '' : t('nats.kv.badKey');
	});
	const valueError = computed(() => (editing.value && new TextEncoder().encode(editing.value.value).length > NATS_PUBLISH_MAX_BYTES ? t('nats.send.tooLarge') : ''));
	const saving = ref<boolean>(false);
	async function save(): Promise<void> {
		const e = editing.value;
		if (!e || saving.value || !e.key.trim() || keyError.value || valueError.value) return;
		const key = e.key.trim();
		const exists = e.isNew && keys.value?.includes(key);
		const ok = await ask({ title: t(exists ? 'nats.kv.overwriteTitle' : 'nats.kv.putTitle', { key }), message: exists ? t('nats.kv.overwriteMessage') : undefined, confirmLabel: t('nats.kv.save'), destructive: !!exists });
		if (!ok) return;
		saving.value = true;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'kvPut', bucket: props.bucket, key, value: e.value });
			if (result.op === 'kvPut') showToast(t('nats.kv.saved', { key, revision: result.revision }), 'success', 2500);
			editing.value = null;
			if (keys.value && !keys.value.includes(key)) keys.value = [...keys.value, key].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
			selected.value = key;
			await loadEntry();
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			saving.value = false;
		}
	}
	const purgeToo = ref<boolean>(false);
	async function remove(): Promise<void> {
		const key = selected.value;
		if (!key) return;
		const ok = await ask({
			title: t('nats.kv.deleteTitle', { key }),
			message: t(purgeToo.value ? 'nats.kv.purgeMessage' : 'nats.kv.deleteMessage'),
			confirmLabel: t('nats.kv.delete'),
			destructive: true,
		});
		if (!ok) return;
		try {
			await window.api.connections.nats(props.connection.id, { op: 'kvDelete', bucket: props.bucket, key, purge: purgeToo.value });
			showToast(t('nats.kv.deleted', { key }), 'success', 2500);
			keys.value = keys.value?.filter(k => k !== key) ?? null;
			await loadEntry();
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	watch(
		() => [props.connection.id, props.bucket],
		() => {
			keys.value = null;
			selected.value = null;
			entry.value = null;
			history.value = [];
			editing.value = null;
			filter.value = '';
			void loadKeys();
		},
	);
	void loadKeys();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="bucket">{{ bucket }}</h2>
				<p v-if="row" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span>{{ t('nats.kv.valuesN', { n: formatCount(row.values) }) }}</span>
					<span>{{ formatBytes(row.bytes) }}</span>
					<span>{{ t('nats.kv.historyN', { n: row.history }) }}</span>
					<span>{{ t('nats.kv.ttl', { ttl: ageText(row.ttlMs, t('nats.forever')) }) }}</span>
				</p>
			</div>
			<button v-if="writable" type="button" class="icon-button" :title="t('nats.kv.newKey')" @click="startNew"><Plus class="size-3.5" /></button>
			<button type="button" class="icon-button" :title="t('nats.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<div class="flex min-h-0 flex-1 flex-col">
			<!-- Keys -->
			<form class="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-4 text-xs" @submit.prevent="loadKeys">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input
					v-model="filter"
					class="h-full min-w-0 flex-1 bg-transparent font-mono text-zinc-900 outline-none placeholder:text-zinc-400"
					:placeholder="t('nats.kv.filterPlaceholder')"
					:aria-label="t('nats.kv.filter')"
					:aria-invalid="!filterValid"
					spellcheck="false"
				/>
				<button type="submit" class="grid size-6 shrink-0 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :title="t('nats.refresh')"><RefreshCw class="size-3.5" :class="{ 'animate-spin': keysBusy }" /></button>
			</form>
			<p v-if="keysError" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ keysError }}</p>
			<ul class="max-h-[38%] min-h-24 shrink-0 overflow-y-auto border-b border-zinc-200 py-1" role="listbox" :aria-label="t('nats.kv.keys')">
				<li
					v-for="k in keys ?? []"
					:key="k"
					role="option"
					:aria-selected="k === selected && !editing?.isNew"
					class="mx-1 flex h-7 cursor-default items-center rounded-md px-3 font-mono text-xs"
					:class="k === selected && !editing?.isNew ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'"
					:title="k"
					@click="choose(k)"
				>
					<span class="truncate">{{ k }}</span>
				</li>
				<li v-if="keys && !keys.length" class="px-4 py-6 text-center text-xs text-zinc-400">{{ t('nats.kv.noKeys') }}</li>
				<li v-if="!keys && keysBusy" class="grid place-items-center py-6 text-zinc-400"><Loader2 class="size-4 animate-spin" /></li>
			</ul>
			<p v-if="capped" class="shrink-0 border-b border-zinc-200 px-4 py-1.5 text-[11px] text-amber-700">{{ t('nats.kv.capped', { n: formatCount(keys?.length ?? 0) }) }}</p>

			<!-- The key: editor, or value and history -->
			<div class="min-h-0 flex-1 overflow-y-auto">
				<form v-if="editing" class="flex flex-col gap-3 px-4 py-4 text-xs" @submit.prevent="save">
					<h3 class="section-title mb-0!">{{ editing.isNew ? t('nats.kv.newKey') : t('nats.kv.editTitle', { key: editing.key }) }}</h3>
					<label v-if="editing.isNew" class="block">
						<span class="field-label">{{ t('nats.kv.key') }}</span>
						<input v-model="editing.key" class="field-input font-mono text-xs" spellcheck="false" placeholder="config.app.timeout" :aria-invalid="!!keyError" autofocus />
						<p v-if="keyError" class="field-error">{{ keyError }}</p>
					</label>
					<label class="block">
						<span class="field-label">{{ t('nats.kv.value') }}</span>
						<textarea v-model="editing.value" rows="10" spellcheck="false" class="field-input h-auto resize-y py-2 font-mono text-xs leading-relaxed" :aria-invalid="!!valueError" @keydown.meta.enter.prevent="save" />
						<p v-if="valueError" class="field-error">{{ valueError }}</p>
					</label>
					<div class="flex justify-end gap-2">
						<button type="button" class="btn-secondary" @click="editing = null">{{ t('nats.cancel') }}</button>
						<button type="submit" class="btn-primary" :disabled="saving || !editing.key.trim() || !!keyError || !!valueError">{{ t('nats.kv.save') }}</button>
					</div>
				</form>
				<div v-else-if="!selected" class="grid h-full min-h-24 place-items-center text-xs text-zinc-400">{{ t('nats.kv.pick') }}</div>
				<div v-else class="flex flex-col gap-5 px-4 py-4 text-xs">
					<div class="flex items-start gap-2">
						<div class="min-w-0 flex-1">
							<h3 class="truncate font-mono text-[13px] font-medium text-zinc-900" :title="selected">{{ selected }}</h3>
							<p v-if="entry" class="mt-1 flex flex-wrap gap-x-3 text-[11px] text-zinc-500 tabular-nums">
								<span>{{ t('nats.kv.revision', { n: entry.revision }) }}</span>
								<span>{{ formatStamp(entry.created) }}</span>
								<span v-if="live?.payload">{{ formatBytes(live.payload.bytes) }}</span>
							</p>
						</div>
						<Loader2 v-if="entryBusy" class="mt-1 size-3.5 animate-spin text-zinc-400" />
						<template v-if="live">
							<button type="button" class="icon-button" :title="t('nats.browse.copy')" @click="copyToClipboard(live.payload?.encoding === 'base64' ? live.payload.text : (view?.text ?? ''))"><Copy class="size-3.5" /></button>
							<template v-if="writable">
								<button type="button" class="icon-button" :title="t('nats.kv.edit')" :disabled="live.payload?.encoding === 'base64' || live.payload?.truncated" @click="startEdit"><Pencil class="size-3.5" /></button>
								<button type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('nats.kv.delete')" @click="remove"><Trash2 class="size-3.5" /></button>
							</template>
						</template>
					</div>
					<p v-if="entry && !live" class="rounded-md bg-zinc-50 px-3 py-2 text-zinc-600">{{ t('nats.kv.gone', { op: entry.operation }) }}</p>
					<p v-else-if="!entry && !entryBusy" class="rounded-md bg-zinc-50 px-3 py-2 text-zinc-600">{{ t('nats.kv.missing') }}</p>
					<template v-if="view && live?.payload">
						<p v-if="live.payload.encoding === 'base64'" class="text-zinc-600">{{ t('nats.browse.binary', { size: formatBytes(live.payload.bytes) }) }}</p>
						<UiCodeView :text="view.text" :language="view.kind === 'json' ? 'json' : 'text'" fit :max-height="320" class="rounded-md border border-zinc-200 bg-white" data-selectable />
						<p v-if="live.payload.truncated" class="text-amber-700">{{ t('nats.browse.truncated', { size: formatBytes(live.payload.bytes) }) }}</p>
					</template>
					<label v-if="writable && live" class="flex items-center gap-1.5 text-zinc-600" :title="t('nats.kv.purgeHint')"><UiCheckbox v-model="purgeToo" :label="t('nats.kv.purgeToo')" />{{ t('nats.kv.purgeToo') }}</label>

					<section v-if="history.length">
						<h3 class="section-title">{{ t('nats.kv.history') }}</h3>
						<div class="overflow-hidden rounded-lg border border-zinc-200">
							<div v-for="h in history" :key="h.revision" class="border-zinc-100 not-first:border-t">
								<button type="button" class="flex h-8 w-full items-center gap-2 px-3 text-left hover:bg-zinc-50" :aria-expanded="openRevision === h.revision" @click="openRevision = openRevision === h.revision ? null : h.revision">
									<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': openRevision === h.revision }" />
									<span class="w-12 shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums">#{{ h.revision }}</span>
									<span class="w-12 shrink-0 text-[10px] font-semibold" :class="h.operation === 'PUT' ? 'text-zinc-500' : 'text-rose-600'">{{ h.operation }}</span>
									<span class="min-w-0 flex-1 truncate font-mono text-zinc-500">{{ payloadSummary(h.payload) }}</span>
									<span class="shrink-0 text-[11px] text-zinc-400 tabular-nums">{{ formatStamp(h.created) }}</span>
								</button>
								<div v-if="openRevision === h.revision && h.payload" class="border-t border-zinc-100 bg-zinc-50/60 p-3" data-selectable>
									<UiCodeView :text="payloadView(h.payload).text" :language="payloadView(h.payload).kind === 'json' ? 'json' : 'text'" fit :max-height="240" class="rounded-md border border-zinc-200 bg-white" />
								</div>
							</div>
						</div>
					</section>
				</div>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
</style>
