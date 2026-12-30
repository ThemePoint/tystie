<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Download, Folder, FolderPlus, Loader2, Archive, RefreshCw, Search, Trash2, Upload, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { baseName, isImage, STORAGE_DELIMITER, type StorageObject } from '../../../shared/objectStorage';
	import { isFileServer } from '../../../shared/platforms';
	import { formatBytes, formatCount, formatDateTime } from '../../format';
	import { useLayout } from '../../composables/useLayout';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiLayoutToggle from '../ui/UiLayoutToggle.vue';
	import StorageObjectPanel from './StorageObjectPanel.vue';
	import { useExplorer } from '../../composables/useExplorer';
	import { fileIcon } from './storageFormat';

	/**
	 * A bucket (container) like a folder on disk: the path as breadcrumbs, folders and files of the
	 * current folder as a list or gallery, the chosen file in a panel on the right. Files dropped from
	 * the Finder are uploaded into the current folder.
	 */
	const props = defineProps<{ connection: Connection; bucket: string }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	// ---- where we are ----
	const prefix = ref<string>('');
	const crumbs = computed(() => {
		const parts = prefix.value.split(STORAGE_DELIMITER).filter(Boolean);
		return parts.map((name, i) => ({ name, prefix: parts.slice(0, i + 1).join(STORAGE_DELIMITER) + STORAGE_DELIMITER }));
	});
	function go(next: string): void {
		prefix.value = next;
		search.value = '';
		void load();
	}

	// ---- the listing ----
	const folders = ref<string[]>([]);
	const objects = ref<StorageObject[]>([]);
	const next = ref<string | null>(null);
	const loading = ref<boolean>(true);
	const error = ref<string>('');
	const search = ref<string>('');
	let generation = 0;

	async function load(more: boolean = false): Promise<void> {
		const mine = ++generation;
		loading.value = true;
		try {
			const result = await window.api.connections.storage(props.connection.id, { op: 'list', bucket: props.bucket, prefix: prefix.value, search: search.value.trim() || undefined, token: more ? next.value : null });
			if (mine !== generation || result.op !== 'list') return;
			folders.value = more ? [...folders.value, ...result.listing.folders] : result.listing.folders;
			objects.value = more ? [...objects.value, ...result.listing.objects] : result.listing.objects;
			next.value = result.listing.next;
			error.value = '';
			if (!more) {
				picked.value = new Set();
				if (open.value && !objects.value.some(o => o.key === open.value)) open.value = null;
			}
		} catch (err) {
			if (mine === generation) error.value = cleanError(err);
		} finally {
			if (mine === generation) loading.value = false;
		}
	}
	// Only once the connection is up (a restored tab is shown before it is), and again after a reconnect.
	const { statusOf } = useExplorer();
	const connected = computed(() => statusOf(props.connection.id) === 'connected');
	watch(
		connected,
		live => {
			if (live) void load();
		},
		{ immediate: true },
	);
	watch(
		() => props.bucket,
		() => go(''),
	);
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	watch(search, () => {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => void load(), 250);
	});

	const name = (key: string): string => key.slice(prefix.value.length).replace(/\/$/, '');

	// ---- list or gallery, the open file ----
	const layout = useLayout('storage');
	const gallery = computed(() => layout.value === 'gallery');
	const open = ref<string | null>(null);
	// A double click (or the panel's "Open") shows the file in a tab of its own. This tab stays as it is.
	const explorer = useExplorer();
	/** A click opens or closes the panel. The second click of a double click (which opens the tab) changes nothing. */
	function pick(key: string, event: MouseEvent): void {
		if (event.detail > 1) return;
		open.value = open.value === key ? null : key;
	}
	function openTab(key: string): void {
		explorer.selectStorageFile({ connectionId: props.connection.id, bucket: props.bucket, key });
	}
	const root = ref<HTMLElement | null>(null);
	const panel = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('storageObject', root);
	useEscapeClose(panel, () => (open.value = null));

	/** Gallery thumbnails: images below 2 MB, loaded as they come (at most 48 per folder). */
	const thumbs = ref<Record<string, string>>({});
	watch([objects, gallery], async () => {
		if (!gallery.value) return;
		const wanted = objects.value.filter(o => isImage(o.key) && o.size <= 2 * 1024 * 1024 && !(o.key in thumbs.value)).slice(0, 48);
		for (const o of wanted) {
			try {
				const result = await window.api.connections.storage(props.connection.id, { op: 'preview', bucket: props.bucket, key: o.key });
				if (result.op === 'preview' && result.preview.kind === 'image') thumbs.value = { ...thumbs.value, [o.key]: result.preview.content };
			} catch {
				// No thumbnail; the card keeps its icon.
			}
		}
	});

	// ---- selection ----
	const picked = ref<Set<string>>(new Set());
	const allKeys = computed(() => [...folders.value, ...objects.value.map(o => o.key)]);
	const allPicked = computed(() => allKeys.value.length > 0 && allKeys.value.every(k => picked.value.has(k)));
	function toggle(key: string): void {
		const nextSet = new Set(picked.value);
		if (nextSet.has(key)) nextSet.delete(key);
		else nextSet.add(key);
		picked.value = nextSet;
	}
	const toggleAll = (): void => void (picked.value = allPicked.value ? new Set() : new Set(allKeys.value));

	// ---- actions ----
	const busy = ref<string>('');
	async function run<T>(label: string, work: () => Promise<T>): Promise<T | undefined> {
		busy.value = label;
		try {
			return await work();
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return undefined;
		} finally {
			busy.value = '';
		}
	}
	async function download(keys: string[]): Promise<void> {
		const result = await run(t('storage.downloading'), () => window.api.connections.storage(props.connection.id, { op: 'download', bucket: props.bucket, keys }));
		if (result?.op === 'download' && result.folder) showToast(t('storage.downloaded', { n: result.count, folder: result.folder }, result.count), 'success', 4000);
	}
	async function remove(keys: string[]): Promise<void> {
		const folderCount = keys.filter(k => k.endsWith(STORAGE_DELIMITER)).length;
		const ok = await confirm({
			title: keys.length === 1 ? t('storage.deleteOne', { name: name(keys[0]) || baseName(keys[0]) }) : t('storage.deleteMany', { n: keys.length }),
			message: folderCount ? t('storage.deleteFolders', { n: folderCount }, folderCount) : t(isFileServer(props.connection.engine) ? 'storage.deleteHintFiles' : 'storage.deleteHint'),
			confirmLabel: t('storage.delete'),
			cancelLabel: t('storage.cancel'),
			destructive: true,
		});
		if (!ok) return;
		const result = await run(t('storage.deleting'), () => window.api.connections.storage(props.connection.id, { op: 'delete', bucket: props.bucket, keys }));
		if (result?.op !== 'delete') return;
		if (open.value && keys.includes(open.value)) open.value = null;
		showToast(t('storage.deleted', { n: result.deleted }, result.deleted), 'success', 3000);
		await load();
	}
	async function upload(paths?: string[]): Promise<void> {
		const result = await run(t('storage.uploading'), () => window.api.connections.storage(props.connection.id, { op: 'upload', bucket: props.bucket, prefix: prefix.value, paths }));
		if (result?.op === 'upload' && result.count) {
			showToast(t('storage.uploaded', { n: result.count }, result.count), 'success', 3000);
			await load();
		}
	}

	// New folder: typed inline in the toolbar.
	const naming = ref<boolean>(false);
	const folderName = ref<string>('');
	async function createFolder(): Promise<void> {
		const clean = folderName.value.trim().replace(/^\/+|\/+$/g, '');
		if (!clean) return;
		const result = await run(t('storage.creating'), () => window.api.connections.storage(props.connection.id, { op: 'mkdir', bucket: props.bucket, prefix: prefix.value + clean + STORAGE_DELIMITER }));
		naming.value = false;
		folderName.value = '';
		if (result) go(prefix.value + clean + STORAGE_DELIMITER);
	}

	// ---- drop from the Finder ----
	const dropping = ref<boolean>(false);
	const hasFiles = (event: DragEvent): boolean => !!event.dataTransfer?.types.includes('Files');
	function onDragOver(event: DragEvent): void {
		if (!writable.value || !hasFiles(event)) return;
		// Ours, not the window's connection-import drop.
		event.preventDefault();
		event.stopPropagation();
		dropping.value = true;
	}
	function onDrop(event: DragEvent): void {
		if (!writable.value || !hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		dropping.value = false;
		const paths = [...(event.dataTransfer?.files ?? [])].map(f => window.api.connections.pathOf(f)).filter(Boolean);
		if (paths.length) void upload(paths);
	}

	const summary = computed(() =>
		[folders.value.length ? t('storage.folderCount', { n: folders.value.length }, folders.value.length) : '', t('storage.fileCount', { n: formatCount(objects.value.length) }, objects.value.length)].filter(Boolean).join(' · '),
	);
</script>

<template>
	<div ref="root" class="relative flex h-full min-h-0 flex-col" @dragenter="onDragOver" @dragover="onDragOver" @dragleave.self="dropping = false" @drop="onDrop">
		<!-- Path and actions -->
		<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3 text-xs">
			<nav class="flex min-w-0 flex-1 items-center gap-0.5" :aria-label="t('storage.path')">
				<button type="button" class="crumb font-medium" @click="go('')"><Archive class="size-3.5 text-zinc-400" />{{ bucket }}</button>
				<template v-for="c in crumbs" :key="c.prefix">
					<ChevronRight class="size-3 shrink-0 text-zinc-300" />
					<button type="button" class="crumb" @click="go(c.prefix)">{{ c.name }}</button>
				</template>
				<template v-if="naming">
					<ChevronRight class="size-3 shrink-0 text-zinc-300" />
					<form class="flex items-center" @submit.prevent="createFolder">
						<input
							v-model="folderName"
							class="h-6 w-44 rounded border border-zinc-300 bg-white px-1.5 font-mono text-xs outline-none focus:border-zinc-500"
							:placeholder="t('storage.folderName')"
							autofocus
							@keydown.esc="naming = false"
							@blur="!folderName.trim() && (naming = false)"
						/>
					</form>
				</template>
			</nav>
			<label class="flex h-7 w-48 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 focus-within:border-zinc-400">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input v-model="search" class="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" :placeholder="t('storage.searchPlaceholder')" spellcheck="false" />
				<button v-if="search" type="button" class="text-zinc-400 hover:text-zinc-700" :title="t('storage.clearSearch')" @click="search = ''"><X class="size-3" /></button>
			</label>
			<button type="button" class="icon-button" :title="t('storage.refresh')" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
			<template v-if="writable">
				<button type="button" class="icon-button" :title="t('storage.newFolder')" @click="naming = true"><FolderPlus class="size-4" /></button>
				<button type="button" class="action" :disabled="!!busy" @click="upload()"><Upload class="size-3.5" />{{ t('storage.upload') }}</button>
			</template>
		</div>

		<!-- What is picked -->
		<div v-if="picked.size" class="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-3 text-xs">
			<span class="font-medium text-zinc-700">{{ t('storage.picked', { n: picked.size }, picked.size) }}</span>
			<button type="button" class="action ml-2" :disabled="!!busy" @click="download([...picked])"><Download class="size-3.5" />{{ t('storage.download') }}</button>
			<button v-if="writable" type="button" class="action text-danger hover:text-danger" :disabled="!!busy" @click="remove([...picked])"><Trash2 class="size-3.5" />{{ t('storage.delete') }}</button>
			<button type="button" class="ml-auto text-zinc-500 hover:text-zinc-900" @click="picked = new Set()">{{ t('storage.clearPicked') }}</button>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>

		<div class="relative flex min-h-0 flex-1">
			<!-- Gallery -->
			<div v-if="gallery" class="min-h-0 flex-1 overflow-y-auto bg-zinc-50 p-3">
				<div class="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2.5">
					<div v-for="f in folders" :key="f" class="card" :class="{ picked: picked.has(f) }" @click="go(f)">
						<UiCheckbox class="pick" :model-value="picked.has(f)" :label="name(f)" @click.stop @update:model-value="toggle(f)" />
						<span class="grid h-24 place-items-center"><Folder class="size-9 text-zinc-300" /></span>
						<span class="truncate border-t border-zinc-100 px-2.5 py-2 font-medium text-zinc-800">{{ name(f) }}</span>
					</div>
					<div v-for="o in objects" :key="o.key" class="card" :class="{ picked: picked.has(o.key), active: open === o.key }" @click="pick(o.key, $event)" @dblclick="openTab(o.key)">
						<UiCheckbox class="pick" :model-value="picked.has(o.key)" :label="name(o.key)" @click.stop @update:model-value="toggle(o.key)" />
						<span class="checker grid h-24 place-items-center overflow-hidden">
							<img v-if="thumbs[o.key]" :src="thumbs[o.key]" :alt="name(o.key)" class="max-h-full max-w-full object-contain" />
							<component :is="fileIcon(o.key)" v-else class="size-8 text-zinc-300" />
						</span>
						<span class="border-t border-zinc-100 px-2.5 py-2">
							<span class="block truncate text-zinc-800" :title="name(o.key)">{{ name(o.key) }}</span>
							<span class="block text-[11px] text-zinc-400 tabular-nums">{{ formatBytes(o.size) }}</span>
						</span>
					</div>
				</div>
				<p v-if="!folders.length && !objects.length && !loading" class="px-4 py-10 text-center text-xs text-zinc-400">{{ t(search ? 'storage.noMatches' : 'storage.empty') }}</p>
			</div>

			<!-- List -->
			<div v-else class="min-h-0 flex-1 overflow-y-auto">
				<table class="w-full table-fixed text-left text-xs">
					<thead class="sticky top-0 z-10 bg-white text-zinc-500 shadow-[0_1px_0_var(--color-zinc-200)]">
						<tr class="h-8">
							<th class="w-9 pl-3"><UiCheckbox :model-value="allPicked" :indeterminate="!allPicked && picked.size > 0" :label="t('storage.pickAll')" @update:model-value="toggleAll" /></th>
							<th class="font-normal">{{ t('storage.name') }}</th>
							<th class="w-24 pr-4 text-right font-normal">{{ t('storage.size') }}</th>
							<th class="w-40 font-normal">{{ t('storage.modified') }}</th>
							<th class="w-28 pr-3 font-normal">{{ t('storage.storageClass') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="f in folders" :key="f" class="row" :class="{ 'bg-zinc-50': picked.has(f) }" @click="go(f)">
							<td class="pl-3" @click.stop><UiCheckbox :model-value="picked.has(f)" :label="name(f)" @update:model-value="toggle(f)" /></td>
							<td class="truncate">
								<span class="flex items-center gap-2"
									><Folder class="size-4 shrink-0 fill-zinc-200 text-zinc-400" /><span class="truncate font-medium text-zinc-900">{{ name(f) }}</span></span
								>
							</td>
							<td class="pr-4 text-right text-zinc-400">—</td>
							<td />
							<td />
						</tr>
						<tr v-for="o in objects" :key="o.key" class="row" :class="{ 'bg-zinc-100': open === o.key, 'bg-zinc-50': picked.has(o.key) && open !== o.key }" @click="pick(o.key, $event)" @dblclick="openTab(o.key)">
							<td class="pl-3" @click.stop><UiCheckbox :model-value="picked.has(o.key)" :label="name(o.key)" @update:model-value="toggle(o.key)" /></td>
							<td class="truncate">
								<span class="flex items-center gap-2"
									><component :is="fileIcon(o.key)" class="size-4 shrink-0 text-zinc-400" /><span class="truncate text-zinc-900" :title="o.key">{{ name(o.key) }}</span></span
								>
							</td>
							<td class="pr-4 text-right text-zinc-600 tabular-nums">{{ formatBytes(o.size) }}</td>
							<td class="truncate text-zinc-500 tabular-nums">{{ o.modified ? formatDateTime(o.modified) : '—' }}</td>
							<td class="truncate pr-3 text-zinc-400">{{ o.storageClass ?? '' }}</td>
						</tr>
					</tbody>
				</table>
				<p v-if="!folders.length && !objects.length && !loading" class="px-4 py-10 text-center text-xs text-zinc-400">{{ t(search ? 'storage.noMatches' : 'storage.empty') }}</p>
			</div>

			<!-- The open file -->
			<aside v-if="open" ref="panel" class="side-panel" :class="gallery ? 'overlay' : 'inline'" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('data.record.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<StorageObjectPanel :connection="connection" :bucket="bucket" :object-key="open" @close="open = null" @download="download" @delete="remove" @open="openTab" />
			</aside>

			<!-- Drop from the Finder -->
			<div v-if="dropping" class="pointer-events-none absolute inset-2 z-30 grid place-items-center rounded-xl border-2 border-dashed border-zinc-400 bg-white/85 text-sm font-medium text-zinc-700">
				{{ t('storage.dropHere', { folder: prefix || bucket }) }}
			</div>
		</div>

		<div class="flex h-9 shrink-0 items-center gap-3 border-t border-zinc-200 px-3 text-[11px] text-zinc-500">
			<UiLayoutToggle v-model="layout" />
			<span class="tabular-nums">{{ summary }}</span>
			<button v-if="next" type="button" class="font-medium text-zinc-700 underline underline-offset-2 hover:text-zinc-900" :disabled="loading" @click="load(true)">{{ t('storage.more') }}</button>
			<span v-if="busy" class="ml-auto flex items-center gap-1.5 text-zinc-600"><Loader2 class="size-3.5 animate-spin" />{{ busy }}</span>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.crumb {
		@apply flex h-6 min-w-0 shrink-0 items-center gap-1.5 truncate rounded px-1.5 text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900;
	}
	.crumb:last-of-type {
		@apply shrink;
	}
	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
	.action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.row {
		@apply h-9 cursor-default border-b border-zinc-100 hover:bg-zinc-50;
	}
	.card {
		@apply relative flex cursor-default flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white text-xs transition-colors hover:border-zinc-300;
	}
	.card.active {
		@apply border-zinc-500 ring-1 ring-zinc-500/20;
	}
	.card .pick {
		@apply absolute top-2 left-2 z-10 opacity-0 transition-opacity;
	}
	.card:hover .pick,
	.card.picked .pick {
		@apply opacity-100;
	}
	.side-panel {
		@apply z-20 flex flex-col border-l border-zinc-200 bg-white;
	}
	/* Gallery: over the cards. List: beside the list, so its columns stay visible. */
	.side-panel.overlay {
		@apply absolute top-0 right-0 bottom-0 shadow-[-8px_0_24px_-12px_rgb(0_0_0/0.18)];
	}
	.side-panel.inline {
		@apply relative shrink-0;
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.checker {
		background: repeating-conic-gradient(var(--color-zinc-50) 0 25%, transparent 0 50%) 0 0 / 14px 14px;
	}
</style>
