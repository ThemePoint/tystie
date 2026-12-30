<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Clock3, Copy, Download, Link, Loader2, SquareArrowOutUpRight, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { baseName, type StorageDetails, type StoragePreview } from '../../../shared/objectStorage';
	import { isFileServer } from '../../../shared/platforms';
	import { formatBytes, formatDateTime } from '../../format';
	import { useContextMenu } from '../../composables/useContextMenu';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import { csvRows, fileIcon } from './storageFormat';
	import { viewOf, type FileView } from './fileKinds';
	import PdfViewer from './viewers/PdfViewer.vue';

	/** One object: what it is (size, type, metadata), what is in it (preview) and what to do with it. */
	const props = defineProps<{ connection: Connection; bucket: string; objectKey: string }>();
	const emit = defineEmits<{ close: []; download: [keys: string[]]; delete: [keys: string[]]; open: [key: string] }>();
	const { t } = useI18n();

	const details = ref<StorageDetails | null>(null);
	const preview = ref<StoragePreview | null>(null);
	const loading = ref<boolean>(true);
	const error = ref<string>('');
	const previewError = ref<string>('');
	/** PDFs, audio and video: their address in the local cache (see the file tab). */
	const media = ref<{ view: FileView; url: string } | null>(null);

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		previewError.value = '';
		details.value = null;
		preview.value = null;
		media.value = null;
		const key = props.objectKey;
		try {
			const result = await window.api.connections.storage(props.connection.id, { op: 'details', bucket: props.bucket, key });
			if (key !== props.objectKey || result.op !== 'details') return;
			details.value = result.details;
		} catch (err) {
			error.value = cleanError(err);
			loading.value = false;
			return;
		}
		try {
			const result = await window.api.connections.storage(props.connection.id, { op: 'preview', bucket: props.bucket, key });
			if (key !== props.objectKey || result.op !== 'preview') return;
			preview.value = result.preview;
			const view = viewOf(key, result.preview.contentType);
			if (view === 'pdf' || view === 'audio' || view === 'video') {
				const opened = await window.api.connections.storage(props.connection.id, { op: 'open', bucket: props.bucket, key });
				if (key === props.objectKey && opened.op === 'open') media.value = { view, url: opened.url };
			}
		} catch (err) {
			previewError.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(() => [props.bucket, props.objectKey], load, { immediate: true });

	/** JSON pretty-printed, CSV as a table, the rest as it is. */
	const pretty = computed(() => {
		const p = preview.value;
		if (!p || p.kind !== 'text' || p.truncated) return p?.content ?? '';
		if (/json/.test(p.contentType ?? '') || /\.json$/i.test(props.objectKey)) {
			try {
				return JSON.stringify(JSON.parse(p.content), null, 2);
			} catch {
				return p.content;
			}
		}
		return p.content;
	});
	const table = computed(() => (preview.value?.kind === 'text' && (/csv|tab-separated/.test(preview.value.contentType ?? '') || /\.(csv|tsv)$/i.test(props.objectKey)) ? csvRows(preview.value.content) : null));

	const writable = computed(() => !props.connection.readOnly);

	// ---- links ----
	// Signed links work at most 7 days (S3 and GCS allow no more). A click copies one that lasts that
	// long; the clock next to it picks a shorter one.
	const LIFETIMES = [3600, 86_400, 7 * 86_400];
	const LONGEST = LIFETIMES[LIFETIMES.length - 1];
	const { showContextMenu } = useContextMenu();
	const linking = ref<boolean>(false);
	async function copyLink(seconds: number = LONGEST): Promise<void> {
		linking.value = true;
		try {
			const result = await window.api.connections.storage(props.connection.id, { op: 'link', bucket: props.bucket, key: props.objectKey, seconds });
			if (result.op !== 'link') return;
			await navigator.clipboard.writeText(result.url);
			showToast(t('storage.linkCopied', { time: t(`storage.lifetimes.${seconds}`) }), 'success', 3000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			linking.value = false;
		}
	}
	async function pickLifetime(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(
			event,
			LIFETIMES.map(s => ({ id: String(s), label: t('storage.linkFor', { time: t(`storage.lifetimes.${s}`) }) })),
		);
		if (id) await copyLink(Number(id));
	}
	async function copyUri(): Promise<void> {
		if (!details.value) return;
		await navigator.clipboard.writeText(details.value.uri);
		showToast(t('storage.uriCopied'), 'success', 2000);
	}

	const facts = computed(() => {
		const x = details.value;
		if (!x) return [];
		return [
			[t('storage.size'), x.size < 1024 ? formatBytes(x.size) : `${formatBytes(x.size)} (${x.size.toLocaleString()} B)`],
			[t('storage.contentType'), x.contentType ?? '—'],
			[t('storage.modified'), x.modified ? formatDateTime(x.modified) : '—'],
			// File servers have no storage classes.
			...(x.storageClass ? [[t('storage.storageClass'), x.storageClass]] : []),
			...(x.cacheControl ? [['Cache-Control', x.cacheControl]] : []),
			...(x.contentEncoding ? [['Content-Encoding', x.contentEncoding]] : []),
			...(x.etag ? [['ETag', x.etag]] : []),
		] as [string, string][];
	});
	const metadata = computed(() => Object.entries(details.value?.metadata ?? {}));
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col text-xs">
		<header class="flex h-12 shrink-0 items-center gap-1 border-b border-zinc-100 pr-1.5 pl-4">
			<component :is="fileIcon(objectKey)" class="mr-1.5 size-4 shrink-0 text-zinc-500" />
			<div class="mr-1 min-w-0 flex-1">
				<p class="truncate text-[13px] font-medium text-zinc-900" :title="objectKey">{{ baseName(objectKey) }}</p>
				<p class="truncate font-mono text-[11px] text-zinc-400" :title="details?.uri">{{ details?.uri ?? objectKey }}</p>
			</div>
			<button
				type="button"
				class="grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40"
				:disabled="!details"
				:title="t('storage.copyUri')"
				:aria-label="t('storage.copyUri')"
				@click="copyUri"
				><Copy class="size-3.5"
			/></button>
			<button
				v-if="writable"
				type="button"
				class="grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-danger-soft hover:text-danger"
				:title="t('storage.delete')"
				:aria-label="t('storage.delete')"
				@click="emit('delete', [objectKey])"
				><Trash2 class="size-3.5"
			/></button>
			<button type="button" class="grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('storage.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<div class="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-zinc-100 px-4 py-2.5">
			<button type="button" class="action" :title="t('storage.openInTab')" @click="emit('open', objectKey)"><SquareArrowOutUpRight class="size-3.5" />{{ t('storage.open') }}</button>
			<button type="button" class="action" @click="emit('download', [objectKey])"><Download class="size-3.5" />{{ t('storage.download') }}</button>
			<!-- One control: a link that lasts as long as allowed, and behind the clock a shorter one. File servers have no such links. -->
			<span v-if="!isFileServer(connection.engine)" class="split">
				<button type="button" class="split-main" :disabled="linking" :title="t('storage.linkFor', { time: t(`storage.lifetimes.${LONGEST}`) })" @click="copyLink()">
					<Loader2 v-if="linking" class="size-3.5 animate-spin" /><Link v-else class="size-3.5" />{{ t('storage.copyLink') }}
				</button>
				<button type="button" class="split-more" :disabled="linking" :title="t('storage.linkLifetime')" :aria-label="t('storage.linkLifetime')" @click="pickLifetime"><Clock3 class="size-3.5" /></button>
			</span>
		</div>

		<p v-if="error" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-danger" data-selectable>{{ error }}</p>
		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<dl v-if="details" class="grid grid-cols-[7.5rem_1fr] gap-x-3 gap-y-1.5 px-4 py-3" data-selectable>
				<template v-for="[label, value] in facts" :key="label">
					<dt class="text-zinc-500">{{ label }}</dt>
					<dd class="min-w-0 truncate font-mono text-zinc-800" :title="value">{{ value }}</dd>
				</template>
				<template v-if="metadata.length">
					<dt class="col-span-2 mt-2 text-[11px] font-medium text-zinc-500">{{ t('storage.metadata') }}</dt>
					<template v-for="[name, value] in metadata" :key="name">
						<dt class="truncate font-mono text-zinc-500" :title="name">{{ name }}</dt>
						<dd class="min-w-0 truncate font-mono text-zinc-800" :title="value">{{ value }}</dd>
					</template>
				</template>
			</dl>

			<section class="border-t border-zinc-100 px-4 py-3">
				<h3 class="mb-2 flex items-center gap-2 text-[11px] font-medium text-zinc-500">
					{{ t('storage.preview') }}
					<span v-if="preview?.truncated && preview.kind === 'text'" class="font-normal text-zinc-400">{{ t('storage.previewTruncated') }}</span>
				</h3>
				<p v-if="loading" class="flex items-center gap-1.5 text-zinc-400"><Loader2 class="size-3.5 animate-spin" />{{ t('storage.loading') }}</p>
				<p v-else-if="previewError" class="text-zinc-500">{{ previewError }}</p>
				<template v-else-if="preview">
					<div v-if="preview.kind === 'image'" class="checker grid place-items-center rounded-lg border border-zinc-200 p-3">
						<img :src="preview.content" :alt="baseName(objectKey)" class="max-h-96 max-w-full object-contain" />
					</div>
					<div v-else-if="table" class="max-h-[28rem] overflow-auto rounded-lg border border-zinc-200" data-selectable>
						<table class="w-full text-left font-mono text-[11px]">
							<thead class="sticky top-0 bg-zinc-50 text-zinc-500">
								<tr>
									<th v-for="(cell, i) in table[0]" :key="i" class="px-2 py-1.5 font-medium whitespace-nowrap">{{ cell }}</th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="(row, r) in table.slice(1)" :key="r" class="border-t border-zinc-100">
									<td v-for="(cell, i) in row" :key="i" class="px-2 py-1 whitespace-nowrap text-zinc-800">{{ cell }}</td>
								</tr>
							</tbody>
						</table>
					</div>
					<pre v-else-if="preview.kind === 'text'" class="max-h-[28rem] overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-800" data-selectable>{{
						pretty
					}}</pre>
					<div v-else-if="media?.view === 'pdf'" class="flex h-[32rem] flex-col overflow-hidden rounded-lg border border-zinc-200">
						<PdfViewer :key="media.url" :src="media.url" />
					</div>
					<video v-else-if="media?.view === 'video'" :src="media.url" controls preload="metadata" class="max-h-80 w-full rounded-lg bg-zinc-950" />
					<audio v-else-if="media?.view === 'audio'" :src="media.url" controls preload="metadata" class="w-full" />
					<p v-else class="text-zinc-500">{{ t('storage.noPreview', { type: preview.contentType ?? '—' }) }}</p>
				</template>
			</section>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.split {
		@apply inline-flex h-7 items-center rounded-md border border-zinc-200 bg-white transition-colors hover:border-zinc-300;
	}
	.split-main {
		@apply inline-flex h-full items-center gap-1.5 rounded-l-md pr-2 pl-2.5 text-xs font-medium text-zinc-700 transition-colors hover:text-zinc-900 disabled:opacity-40;
	}
	.split-more {
		@apply grid h-full w-7 place-items-center rounded-r-md border-l border-zinc-200 text-zinc-500 transition-colors hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-40;
	}
	/* Transparent images on a light checkerboard. */
	.checker {
		background: repeating-conic-gradient(var(--color-zinc-100) 0 25%, transparent 0 50%) 0 0 / 16px 16px;
	}
</style>
