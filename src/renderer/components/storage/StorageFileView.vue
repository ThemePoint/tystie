<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy, Download, Info, Link, Loader2, RefreshCw } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { baseName, STORAGE_PROPS, TEXT_VIEW_BYTES, type StorageDetails } from '../../../shared/objectStorage';
	import { isFileServer } from '../../../shared/platforms';
	import { formatBytes, formatDateTime } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { useExplorer } from '../../composables/useExplorer';
	import { fileIcon } from './storageFormat';
	import { isMediaView, languageOf, viewOf, type FileView } from './fileKinds';
	import ImageViewer from './viewers/ImageViewer.vue';
	import PdfViewer from './viewers/PdfViewer.vue';
	import MarkdownViewer from './viewers/MarkdownViewer.vue';
	import TableViewer from './viewers/TableViewer.vue';

	/**
	 * One file of a bucket or file server in a tab of its own: shown as what it is (image, PDF, video,
	 * audio, Markdown, table, highlighted code) and beside it what is known about it: the common facts,
	 * what the store adds (version, encryption, owner, …), the user metadata and what the content tells
	 * (dimensions, pages, rows, duration).
	 */
	const props = defineProps<{ connection: Connection; bucket: string; objectKey: string }>();
	const { t, te } = useI18n();

	const details = ref<StorageDetails | null>(null);
	const view = ref<FileView>('probe');
	const text = ref<{ content: string; truncated: boolean } | null>(null);
	const url = ref<string>('');
	const loading = ref<boolean>(true);
	const error = ref<string>('');
	/** A file that is neither text nor something the page can show. */
	const binary = ref<boolean>(false);
	/** What the viewer found out (dimensions, pages, rows, …). */
	const derived = ref<Record<string, string>>({});
	/** Markdown, JSON, CSV and SVG can also be read as their source text. */
	const source = ref<boolean>(false);
	const wrap = ref<boolean>(true);
	const showInfo = ref<boolean>(true);

	const ask = (request: Parameters<typeof window.api.connections.storage>[1]) => window.api.connections.storage(props.connection.id, request);

	async function loadText(): Promise<void> {
		const result = await ask({ op: 'text', bucket: props.bucket, key: props.objectKey });
		if (result.op === 'text') text.value = { content: result.content, truncated: result.truncated };
	}

	async function load(): Promise<void> {
		const key = props.objectKey;
		loading.value = true;
		error.value = '';
		binary.value = false;
		text.value = null;
		url.value = '';
		derived.value = {};
		source.value = false;
		try {
			const result = await ask({ op: 'details', bucket: props.bucket, key });
			if (key !== props.objectKey || result.op !== 'details') return;
			details.value = result.details;
			let kind = viewOf(key, result.details.contentType);
			if (kind === 'probe') {
				// Unknown: the first part tells text from bytes.
				const preview = await ask({ op: 'preview', bucket: props.bucket, key });
				if (preview.op === 'preview' && preview.preview.kind === 'text') kind = 'code';
				else if (preview.op === 'preview' && preview.preview.kind === 'image') kind = 'image';
				else binary.value = true;
			}
			view.value = kind;
			if (binary.value) return;
			if (isMediaView(kind)) {
				const opened = await ask({ op: 'open', bucket: props.bucket, key });
				if (key === props.objectKey && opened.op === 'open') url.value = opened.url;
			} else await loadText();
			// (Read again: TypeScript keeps the `null` from above across the awaits.)
			const loaded = text.value as { content: string; truncated: boolean } | null;
			if (loaded && key === props.objectKey) {
				const lines = loaded.content ? loaded.content.split('\n').length - (loaded.content.endsWith('\n') ? 1 : 0) : 0;
				derived.value = { ...derived.value, lines: `${lines.toLocaleString()}${loaded.truncated ? '+' : ''}` };
			}
		} catch (err) {
			if (key === props.objectKey) error.value = cleanError(err);
		} finally {
			if (key === props.objectKey) loading.value = false;
		}
	}
	// Only once the connection is up (a restored tab is shown before it is), and again after a reconnect.
	const { statusOf } = useExplorer();
	const connected = computed(() => statusOf(props.connection.id) === 'connected');
	watch(
		() => [connected.value, props.connection.id, props.bucket, props.objectKey],
		() => {
			if (connected.value) void load();
		},
		{ immediate: true },
	);

	// The SVG's text is only loaded when its source is asked for.
	watch(source, on => {
		if (on && view.value === 'svg' && !text.value) loadText().catch(err => (error.value = cleanError(err)));
	});

	const info = (facts: Record<string, string>): void => void (derived.value = { ...derived.value, ...facts });

	/** JSON pretty-printed (when it parses), else as it is. */
	const json = computed(() => {
		if (view.value !== 'json' || !text.value) return '';
		if (source.value || text.value.truncated) return text.value.content;
		try {
			return JSON.stringify(JSON.parse(text.value.content), null, 2);
		} catch {
			return text.value.content;
		}
	});
	const hasSource = computed(() => view.value === 'markdown' || view.value === 'json' || view.value === 'table' || view.value === 'svg');
	const showsText = computed(() => view.value === 'code' || (hasSource.value && source.value) || view.value === 'json');
	const language = computed(() => languageOf(view.value === 'table' ? 'x.txt' : props.objectKey));

	function media(event: Event): void {
		const el = event.target as HTMLVideoElement;
		const seconds = el.duration;
		const facts: Record<string, string> = {};
		if (Number.isFinite(seconds)) facts.duration = `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
		if (el.videoWidth) facts.dimensions = `${el.videoWidth} × ${el.videoHeight} px`;
		info(facts);
	}

	// ---- actions ----
	const busy = ref<boolean>(false);
	async function download(): Promise<void> {
		busy.value = true;
		try {
			const result = await ask({ op: 'download', bucket: props.bucket, keys: [props.objectKey] });
			if (result.op === 'download' && result.folder) showToast(t('storage.downloaded', { n: result.count, folder: result.folder }, result.count), 'success', 4000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}
	async function copyUri(): Promise<void> {
		if (!details.value) return;
		await navigator.clipboard.writeText(details.value.uri);
		showToast(t('storage.uriCopied'), 'success', 2000);
	}
	const LINK_SECONDS = 7 * 86_400;
	async function copyLink(): Promise<void> {
		try {
			const result = await ask({ op: 'link', bucket: props.bucket, key: props.objectKey, seconds: LINK_SECONDS });
			if (result.op !== 'link') return;
			await navigator.clipboard.writeText(result.url);
			showToast(t('storage.linkCopied', { time: t(`storage.lifetimes.${LINK_SECONDS}`) }), 'success', 3000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	// ---- the info pane ----
	const facts = computed(() => {
		const x = details.value;
		if (!x) return [];
		return [
			[t('storage.size'), x.size < 1024 ? formatBytes(x.size) : `${formatBytes(x.size)} (${x.size.toLocaleString()} B)`],
			[t('storage.contentType'), x.contentType ?? '—'],
			[t('storage.modified'), x.modified ? formatDateTime(x.modified) : '—'],
			...(x.storageClass ? [[t('storage.storageClass'), x.storageClass]] : []),
			...(x.cacheControl ? [['Cache-Control', x.cacheControl]] : []),
			...(x.contentEncoding ? [['Content-Encoding', x.contentEncoding]] : []),
			...(x.etag ? [['ETag', x.etag]] : []),
		] as [string, string][];
	});
	const properties = computed(() => {
		const p = details.value?.properties ?? {};
		return STORAGE_PROPS.filter(k => p[k]).map(k => [t(`storage.props.${k}`), k === 'created' ? formatDateTime(p[k]!) : p[k]!] as [string, string]);
	});
	const metadata = computed(() => Object.entries(details.value?.metadata ?? {}));
	const content = computed(() => Object.entries(derived.value).map(([k, v]) => [te(`storage.derived.${k}`) ? t(`storage.derived.${k}`) : k, v] as [string, string]));
	const sections = computed(
		() =>
			[
				{ title: t('storage.info.file'), rows: facts.value },
				{ title: t('storage.info.content'), rows: content.value },
				{ title: t('storage.info.store'), rows: properties.value },
				{ title: t('storage.metadata'), rows: metadata.value, mono: true },
			].filter(s => s.rows.length) as { title: string; rows: [string, string][]; mono?: boolean }[],
	);
</script>

<template>
	<div class="flex h-full min-h-0 flex-col bg-white text-xs">
		<header class="flex h-12 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-4">
			<component :is="fileIcon(objectKey)" class="mr-1.5 size-4 shrink-0 text-zinc-500" />
			<div class="mr-2 min-w-0 flex-1">
				<p class="truncate text-[13px] font-medium text-zinc-900" :title="objectKey">{{ baseName(objectKey) }}</p>
				<p class="truncate font-mono text-[11px] text-zinc-400" :title="details?.uri">{{ details?.uri ?? objectKey }}</p>
			</div>
			<button type="button" class="action" :disabled="busy" @click="download"><Download class="size-3.5" />{{ t('storage.download') }}</button>
			<button v-if="!isFileServer(connection.engine)" type="button" class="action" :title="t('storage.linkFor', { time: t(`storage.lifetimes.${LINK_SECONDS}`) })" @click="copyLink"><Link class="size-3.5" />{{ t('storage.copyLink') }}</button>
			<button type="button" class="icon" :disabled="!details" :title="t('storage.copyUri')" :aria-label="t('storage.copyUri')" @click="copyUri"><Copy class="size-3.5" /></button>
			<button type="button" class="icon" :title="t('storage.refresh')" :aria-label="t('storage.refresh')" @click="load"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
			<button type="button" class="icon" :class="{ 'bg-zinc-100 text-zinc-800': showInfo }" :title="t('storage.info.toggle')" :aria-label="t('storage.info.toggle')" :aria-pressed="showInfo" @click="showInfo = !showInfo"
				><Info class="size-3.5"
			/></button>
		</header>

		<div class="flex min-h-0 flex-1">
			<main class="flex min-w-0 flex-1 flex-col">
				<p v-if="error" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-danger" data-selectable>{{ error }}</p>
				<p v-else-if="loading" class="flex items-center gap-1.5 p-6 text-zinc-400"><Loader2 class="size-3.5 animate-spin" />{{ t('storage.loading') }}</p>
				<div v-else-if="binary" class="grid flex-1 place-items-center p-8 text-center">
					<div>
						<p class="mb-3 text-zinc-500">{{ t('storage.view.noViewer', { type: details?.contentType ?? '—' }) }}</p>
						<button type="button" class="action mx-auto" :disabled="busy" @click="download"><Download class="size-3.5" />{{ t('storage.download') }}</button>
					</div>
				</div>
				<template v-else>
					<!-- Switches between the view and the text, and line wrapping for text. -->
					<div v-if="hasSource || showsText" class="fv-toolbar">
						<template v-if="hasSource">
							<button type="button" class="fv-tool" :class="{ on: !source }" @click="source = false">{{ t(`storage.view.as.${view}`) }}</button>
							<button type="button" class="fv-tool" :class="{ on: source }" @click="source = true">{{ t('storage.view.source') }}</button>
						</template>
						<button v-if="showsText" type="button" class="fv-tool" :class="{ on: wrap, 'ml-auto': true }" @click="wrap = !wrap">{{ t('storage.view.wrap') }}</button>
					</div>
					<p v-if="text?.truncated" class="shrink-0 border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-[11px] text-amber-800">{{ t('storage.view.truncated', { size: formatBytes(TEXT_VIEW_BYTES) }) }}</p>

					<UiCodeView v-if="showsText && text" class="min-h-0 flex-1" :text="view === 'json' ? json : text.content" language="text" :extension="language" :wrap="wrap" />
					<template v-else-if="!source">
						<ImageViewer v-if="(view === 'image' || view === 'svg') && url" :src="url" :name="baseName(objectKey)" @info="info" />
						<PdfViewer v-else-if="view === 'pdf' && url" :key="url" :src="url" @info="info" />
						<div v-else-if="view === 'video' && url" class="grid min-h-0 flex-1 place-items-center bg-zinc-950 p-4">
							<video :src="url" controls preload="metadata" class="max-h-full max-w-full" @loadedmetadata="media" />
						</div>
						<div v-else-if="view === 'audio' && url" class="grid flex-1 place-items-center p-8">
							<audio :src="url" controls preload="metadata" class="w-full max-w-xl" @loadedmetadata="media" />
						</div>
						<MarkdownViewer v-else-if="view === 'markdown' && text" :text="text.content" />
						<TableViewer v-else-if="view === 'table' && text" :key="objectKey" :text="text.content" :truncated="text.truncated" @info="info" />
					</template>
					<p v-else class="flex items-center gap-1.5 p-6 text-zinc-400"><Loader2 class="size-3.5 animate-spin" />{{ t('storage.loading') }}</p>
				</template>
			</main>

			<aside v-if="showInfo && details" class="w-72 shrink-0 overflow-y-auto border-l border-zinc-200 bg-zinc-50/50" data-selectable>
				<section v-for="s in sections" :key="s.title" class="border-b border-zinc-100 px-4 py-3">
					<h3 class="mb-2 text-[11px] font-medium text-zinc-500">{{ s.title }}</h3>
					<dl class="grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-1.5">
						<template v-for="[label, value] in s.rows" :key="label">
							<dt class="truncate text-zinc-500" :class="{ 'font-mono': s.mono }" :title="label">{{ label }}</dt>
							<dd class="min-w-0 font-mono break-all text-zinc-800">{{ value }}</dd>
						</template>
					</dl>
				</section>
			</aside>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.icon {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40;
	}
</style>

<style>
	@reference '../../style.css';

	/* Shared by the viewers: their own row of switches above the content. */
	.fv-toolbar {
		@apply flex h-9 shrink-0 items-center gap-0.5 border-b border-zinc-100 bg-white px-2;
	}
	.fv-tool {
		@apply h-6 rounded-md px-2 text-[11px] font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.fv-tool.on {
		@apply bg-zinc-100 text-zinc-900;
	}
	.fv-tool-icon {
		@apply grid size-6 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
</style>
