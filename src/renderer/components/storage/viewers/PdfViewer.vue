<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, Minus, Plus } from 'lucide-vue-next';
	import { GlobalWorkerOptions, getDocument, type PDFDocumentLoadingTask, type PDFDocumentProxy } from 'pdfjs-dist';
	import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

	/**
	 * A PDF drawn page by page with pdf.js (only the pages near the visible part, sharp on Retina),
	 * read from the local cache in parts. Fit to width or zoomed, ⌘/Ctrl + scroll wheel zooms.
	 */
	const props = defineProps<{ src: string }>();
	const emit = defineEmits<{ info: [facts: Record<string, string>] }>();
	const { t } = useI18n();

	GlobalWorkerOptions.workerSrc = workerUrl;

	const doc = shallowRef<PDFDocumentProxy | null>(null);
	const error = ref<string>('');
	/** Width and height of each page at 100 %, in CSS pixels. */
	const sizes = ref<{ width: number; height: number }[]>([]);
	/** null: as wide as the tab. */
	const zoom = ref<number | null>(null);
	const host = ref<HTMLElement | null>(null);
	const width = ref<number>(0);
	const current = ref<number>(1);

	const scale = computed(() => {
		if (zoom.value !== null) return zoom.value;
		const widest = Math.max(1, ...sizes.value.map(s => s.width));
		return Math.max(0.25, Math.min(2, (width.value - 48) / widest));
	});

	let task: PDFDocumentLoadingTask | null = null;
	async function open(): Promise<void> {
		error.value = '';
		try {
			task = getDocument({ url: props.src });
			const pdf = await task.promise;
			doc.value = pdf;
			const list: { width: number; height: number }[] = [];
			for (let n = 1; n <= pdf.numPages; n++) {
				const viewport = (await pdf.getPage(n)).getViewport({ scale: 1 });
				list.push({ width: viewport.width, height: viewport.height });
			}
			sizes.value = list;
			const meta = await pdf.getMetadata().catch(() => null);
			const info = (meta?.info ?? {}) as Record<string, unknown>;
			const facts: Record<string, string> = { pages: String(pdf.numPages) };
			for (const [key, name] of [
				['Title', 'title'],
				['Author', 'author'],
				['Producer', 'producer'],
				['PDFFormatVersion', 'pdfVersion'],
			] as const)
				if (typeof info[key] === 'string' && info[key]) facts[name] = info[key] as string;
			emit('info', facts);
			await nextTick();
			observe();
		} catch (err) {
			error.value = err instanceof Error ? err.message : String(err);
		}
	}

	// ---- drawing: a page when it comes near the visible part, again after zooming ----
	const canvases = new Map<number, HTMLCanvasElement>();
	const drawn = new Map<number, number>();
	const visible = new Set<number>();
	let pageObserver: IntersectionObserver | null = null;

	async function draw(n: number): Promise<void> {
		const canvas = canvases.get(n);
		const pdf = doc.value;
		if (!canvas || !pdf || drawn.get(n) === scale.value) return;
		const s = scale.value;
		drawn.set(n, s);
		const page = await pdf.getPage(n);
		const ratio = window.devicePixelRatio || 1;
		const viewport = page.getViewport({ scale: s * ratio });
		canvas.width = Math.floor(viewport.width);
		canvas.height = Math.floor(viewport.height);
		try {
			await page.render({ canvas, viewport }).promise;
		} catch {
			drawn.delete(n);
		}
	}
	function observe(): void {
		pageObserver?.disconnect();
		pageObserver = new IntersectionObserver(
			entries => {
				for (const entry of entries) {
					const n = Number((entry.target as HTMLElement).dataset.page);
					if (entry.isIntersecting) {
						visible.add(n);
						void draw(n);
					} else visible.delete(n);
				}
				if (visible.size) current.value = Math.min(...visible);
			},
			{ root: host.value, rootMargin: '600px 0px' },
		);
		for (const canvas of canvases.values()) pageObserver.observe(canvas);
	}
	watch(scale, () => {
		for (const n of visible) void draw(n);
	});
	const bind = (n: number, el: unknown): void => void (el instanceof HTMLCanvasElement ? canvases.set(n, el) : canvases.delete(n));

	const resize = new ResizeObserver(([entry]) => (width.value = entry.contentRect.width));
	onMounted(() => {
		if (host.value) resize.observe(host.value);
		void open();
	});
	onBeforeUnmount(() => {
		resize.disconnect();
		pageObserver?.disconnect();
		void task?.destroy();
	});

	function step(direction: 1 | -1): void {
		const now = scale.value;
		zoom.value = Math.min(4, Math.max(0.25, Math.round((direction > 0 ? now * 1.25 : now / 1.25) * 100) / 100));
	}
	function wheel(event: WheelEvent): void {
		if (!event.ctrlKey && !event.metaKey) return;
		event.preventDefault();
		zoom.value = Math.min(4, Math.max(0.25, scale.value * Math.exp(-event.deltaY / 300)));
	}
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<div class="fv-toolbar">
			<button type="button" class="fv-tool" :class="{ on: zoom === null }" @click="zoom = null">{{ t('storage.view.fitWidth') }}</button>
			<button type="button" class="fv-tool" :class="{ on: zoom === 1 }" @click="zoom = 1">100 %</button>
			<span class="mx-1 h-4 w-px bg-zinc-200" />
			<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomOut')" :aria-label="t('storage.view.zoomOut')" @click="step(-1)"><Minus class="size-3.5" /></button>
			<span class="w-12 text-center font-mono text-[11px] text-zinc-500 tabular-nums">{{ Math.round(scale * 100) }} %</span>
			<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomIn')" :aria-label="t('storage.view.zoomIn')" @click="step(1)"><Plus class="size-3.5" /></button>
			<span v-if="sizes.length" class="ml-auto pr-1 text-[11px] text-zinc-500 tabular-nums">{{ t('storage.view.page', { page: current, pages: sizes.length }) }}</span>
		</div>
		<div ref="host" class="min-h-0 flex-1 overflow-auto bg-zinc-100" @wheel="wheel">
			<p v-if="error" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<p v-else-if="!sizes.length" class="flex items-center gap-1.5 p-6 text-xs text-zinc-400"><Loader2 class="size-3.5 animate-spin" />{{ t('storage.loading') }}</p>
			<div v-else class="mx-auto flex w-max flex-col items-center gap-4 p-6">
				<canvas v-for="(size, i) in sizes" :key="i" :ref="el => bind(i + 1, el)" :data-page="i + 1" class="bg-white shadow-sm" :style="{ width: `${size.width * scale}px`, height: `${size.height * scale}px` }" />
			</div>
		</div>
	</div>
</template>
