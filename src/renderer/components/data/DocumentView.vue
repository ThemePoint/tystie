<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronsDownUp, ChevronsUpDown, ClipboardCopy, CopyPlus, Pencil, Plus, Trash2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { DocField, DocItem, DocPage } from '../../../shared/documents';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';
	import DocTree from './DocTree.vue';
	import UiPager from '../ui/UiPager.vue';
	import UiLayoutToggle from '../ui/UiLayoutToggle.vue';
	import { useLayout } from '../../composables/useLayout';
	import DocumentPanel from './DocumentPanel.vue';
	import { idKeyOf, idLabelOf, previewOf } from './docFields';
	import { dialectOf } from '../../../shared/platforms';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';

	/**
	 * A collection as documents: one card per document with its fields as a tree (types kept: ObjectId,
	 * dates, Long, Decimal …), edited as a whole in mongosh syntax, cloned, copied or deleted. Filter and
	 * sort come from the bar above (the same as the raw table).
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string; where: string; orderBy: string }>();
	const { t, locale } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);
	const dialect = computed(() => dialectOf(props.connection.engine));
	const idKey = computed(() => idKeyOf(dialect.value));

	// ---- pages ----
	const PAGE = 20;
	const docs = ref<DocItem[]>([]);
	const offset = ref<number>(0);
	const more = ref<boolean>(false);
	const total = ref<number | null>(null);
	const loading = ref<boolean>(false);
	const error = ref<string>('');

	async function load(): Promise<void> {
		loading.value = true;
		try {
			const page = (await window.api.connections.documents(props.connection.id, { op: 'find', schema: props.schema, table: props.table, where: props.where, orderBy: props.orderBy, limit: PAGE, offset: offset.value })) as DocPage;
			docs.value = page.docs;
			more.value = page.more;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
			docs.value = [];
		} finally {
			loading.value = false;
		}
	}
	async function count(): Promise<void> {
		total.value = await window.api.connections.tableCount(props.connection.id, props.schema, props.table, { where: props.where }).catch(() => null);
	}
	watch(
		() => [props.connection.id, props.schema, props.table, props.where, props.orderBy],
		() => {
			offset.value = 0;
			openId.value = null;
			creating.value = null;
			void load();
			void count();
		},
		{ immediate: false },
	);
	const refresh = async (): Promise<void> => {
		await Promise.all([load(), count()]);
	};
	defineExpose({ refresh });
	async function goTo(next: number): Promise<void> {
		offset.value = next;
		await load();
	}

	// ---- folding: one signal for all cards ----
	const expand = ref<number>(0);
	const unfoldAll = (open: boolean): void => void (expand.value = (Math.abs(expand.value) + 1) * (open ? 1 : -1));

	// ---- list or gallery (kept across restarts) ----
	const layout = useLayout('documents');
	/** Fields a gallery card shows before "+n more". */
	const CARD_FIELDS = 6;
	const cardFields = (doc: DocItem): DocItem['fields'] => doc.fields.filter(f => f.key !== idKey.value).slice(0, CARD_FIELDS);
	const moreFields = (doc: DocItem): number => Math.max(0, doc.fields.filter(f => f.key !== idKey.value).length - CARD_FIELDS);

	// ---- the document panel ----
	const root = ref<HTMLElement | null>(null);
	const panel = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('document', root);
	const openId = ref<string | null>(null);
	const openIndex = computed(() => docs.value.findIndex(d => d.id === openId.value));
	const openDoc = computed(() => (openIndex.value >= 0 ? docs.value[openIndex.value] : null));
	const openPanel = (doc: DocItem): void => {
		creating.value = null;
		openId.value = openId.value === doc.id ? null : doc.id;
	};
	const closePanel = (): void => {
		openId.value = null;
		creating.value = null;
	};
	useEscapeClose(panel, closePanel);
	function step(delta: number): void {
		const next = docs.value[openIndex.value + delta];
		if (next) openId.value = next.id;
	}
	function onSaved(saved: DocItem): void {
		const at = docs.value.findIndex(d => d.id === saved.id);
		if (at >= 0) docs.value[at] = saved;
	}

	// ---- adding one ----
	/** A new document in the panel: empty, or a clone (the original's fields without `_id`). */
	const creating = ref<{ template: DocField[] | null } | null>(null);
	function startNew(template: DocField[] | null = null): void {
		openId.value = null;
		creating.value = { template };
	}
	const clone = (doc: DocItem): void => startNew(doc.fields.filter(f => f.key !== idKey.value));
	function onCreated(doc: DocItem): void {
		docs.value = [doc, ...docs.value];
		if (total.value !== null) total.value += 1;
		creating.value = null;
		openId.value = doc.id;
	}

	async function remove(doc: DocItem): Promise<void> {
		const ok = await confirm({
			title: t('documents.deleteTitle', { id: doc.idText }),
			message: [t('documents.deleteMessage'), isProtected(props.connection) ? t('activity.production') : ''].filter(Boolean).join(' '),
			confirmLabel: t('documents.delete'),
			cancelLabel: t('queue.cancel'),
			destructive: true,
		});
		if (!ok) return;
		try {
			await window.api.connections.documents(props.connection.id, { op: 'delete', schema: props.schema, table: props.table, id: doc.id });
			docs.value = docs.value.filter(d => d.id !== doc.id);
			if (total.value !== null) total.value = Math.max(0, total.value - 1);
			showToast(t('documents.deleted'));
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
	}

	void refresh();
</script>

<template>
	<div ref="root" class="relative flex h-full min-h-0 flex-col bg-zinc-50">
		<div class="flex h-9 shrink-0 items-center gap-1 border-b border-zinc-200 bg-white px-3 text-xs text-zinc-500">
			<span class="mr-auto">{{ total === null ? '' : t('documents.count', { n: total.toLocaleString(locale) }, total) }}</span>
			<template v-if="layout === 'list'">
				<button type="button" class="tool" :title="t('documents.unfold')" @click="unfoldAll(true)"><ChevronsUpDown class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('documents.fold')" @click="unfoldAll(false)"><ChevronsDownUp class="size-3.5" /></button>
			</template>
			<template v-if="writable">
				<span class="mx-1 h-4 w-px bg-zinc-200" />
				<button type="button" class="flex h-7 items-center gap-1.5 rounded-md px-2 font-medium text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900" @click="startNew()"><Plus class="size-3.5" />{{ t('documents.new') }}</button>
			</template>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>

		<div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
			<div class="mx-auto flex flex-col gap-3" :class="layout === 'gallery' ? 'max-w-none' : 'max-w-5xl'">
				<section v-for="doc in docs" v-show="layout === 'list'" :key="doc.id" class="card group" :class="{ 'border-zinc-400': openId === doc.id }">
					<header class="card-head">
						<span class="truncate font-mono text-zinc-500"
							><span class="text-zinc-400">{{ idLabelOf(dialect) }}</span> {{ doc.idText }}</span
						>
						<span class="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
							<button type="button" class="tool" :title="t(writable ? 'documents.edit' : 'documents.open')" @click="openPanel(doc)"><Pencil class="size-3.5" /></button>
							<button v-if="writable" type="button" class="tool" :title="t('documents.clone')" @click="clone(doc)"><CopyPlus class="size-3.5" /></button>
							<button type="button" class="tool" :title="t('documents.copy')" @click="copyToClipboard(doc.source)"><ClipboardCopy class="size-3.5" /></button>
							<button v-if="writable" type="button" class="tool hover:text-rose-600" :title="t('documents.delete')" @click="remove(doc)"><Trash2 class="size-3.5" /></button>
						</span>
					</header>
					<div class="overflow-x-auto px-3 py-2" @dblclick="openPanel(doc)">
						<DocTree :node="doc.tree" :depth="0" :expand="expand" />
					</div>
				</section>

				<!-- Gallery: compact cards, the first fields of each; a click opens the panel. -->
				<div v-if="layout === 'gallery'" class="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-2.5">
					<button
						v-for="doc in docs"
						:key="doc.id"
						type="button"
						class="card flex flex-col text-left transition-colors hover:border-zinc-300"
						:class="{ 'border-zinc-500! ring-1 ring-zinc-500/20': openId === doc.id }"
						@click="openPanel(doc)"
					>
						<span class="card-head w-full font-mono text-zinc-500"
							><span class="text-zinc-400">{{ idLabelOf(dialect) }}</span
							><span class="truncate">{{ doc.idText }}</span></span
						>
						<dl class="grid w-full grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-3 py-2 text-xs">
							<template v-for="f in cardFields(doc)" :key="f.key">
								<dt class="max-w-24 truncate font-mono text-zinc-400">{{ f.key }}</dt>
								<dd class="truncate text-zinc-800" :class="{ 'font-mono text-[11px] text-zinc-500': f.type === 'object' || f.type === 'array' }">{{ previewOf(f) }}</dd>
							</template>
						</dl>
						<span v-if="moreFields(doc)" class="mt-auto px-3 pb-2 text-[11px] text-zinc-400">{{ t('documents.moreFields', { n: moreFields(doc) }) }}</span>
					</button>
				</div>

				<p v-if="!docs.length && !loading && !error" class="py-10 text-center text-xs text-zinc-400">{{ t('documents.none') }}</p>
			</div>
		</div>

		<aside v-if="openDoc || creating" ref="panel" class="side-panel" :style="{ width: `${panelSize.width.value}px` }">
			<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('data.record.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
			<DocumentPanel
				:connection="connection"
				:schema="schema"
				:table="table"
				:doc="creating ? null : openDoc"
				:template="creating?.template"
				:writable="writable"
				:position="t('documents.panel.position', { n: offset + openIndex + 1 })"
				:has-prev="openIndex > 0"
				:has-next="openIndex < docs.length - 1"
				@saved="onSaved"
				@created="onCreated"
				@close="closePanel"
				@step="step"
			/>
		</aside>

		<div class="flex h-9 shrink-0 items-center justify-between gap-3 border-t border-zinc-200 bg-white px-3 text-[11px] text-zinc-500">
			<UiLayoutToggle v-model="layout" />
			<UiPager :offset="offset" :shown="docs.length" :page-size="PAGE" :total="total ?? (more ? null : offset + docs.length)" :loading="loading" @go="goTo" />
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* Lies over the documents on the right, above the pager; its left edge drags the width. */
	.side-panel {
		@apply absolute top-9 right-0 bottom-9 z-20 flex flex-col border-b border-l border-zinc-200 bg-white shadow-[-8px_0_24px_-12px_rgb(0_0_0/0.18)];
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.card {
		@apply overflow-hidden rounded-lg border border-zinc-200 bg-white;
	}
	.card-head {
		@apply flex h-9 items-center gap-2 border-b border-zinc-100 px-3 text-xs;
	}
	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.submit {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
