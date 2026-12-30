<script setup lang="ts">
	import { computed } from 'vue';
	import { marked } from 'marked';
	import DOMPurify from 'dompurify';

	/**
	 * Markdown as a document (GitHub flavour: tables, task lists, fenced code). The HTML is cleaned
	 * (no scripts, no forms, no frames, no styles), images from the web are blocked by the page's
	 * content policy. Links never navigate the app: https links open in the browser, `#…` scrolls.
	 */
	const props = defineProps<{ text: string }>();

	const html = computed(() => {
		const raw = marked.parse(props.text, { gfm: true, async: false });
		return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'iframe'], FORBID_ATTR: ['style'], ALLOW_DATA_ATTR: false });
	});

	function click(event: MouseEvent): void {
		const link = (event.target as HTMLElement).closest('a');
		if (!link) return;
		event.preventDefault();
		const href = link.getAttribute('href') ?? '';
		if (href.startsWith('#')) {
			const id = decodeURIComponent(href.slice(1));
			(event.currentTarget as HTMLElement).querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
		} else if (/^https:\/\//i.test(href)) window.open(href, '_blank', 'noopener');
	}
</script>

<template>
	<div class="min-h-0 flex-1 overflow-auto bg-white">
		<!-- eslint-disable-next-line vue/no-v-html -- cleaned by DOMPurify above -->
		<article class="markdown mx-auto max-w-3xl px-8 py-6" data-selectable @click="click" v-html="html" />
	</div>
</template>

<style scoped>
	@reference '../../../style.css';

	.markdown {
		@apply text-[13px] leading-relaxed text-zinc-800;
	}
	.markdown :deep(h1) {
		@apply mt-2 mb-4 border-b border-zinc-200 pb-2 text-2xl font-semibold text-zinc-900;
	}
	.markdown :deep(h2) {
		@apply mt-6 mb-3 border-b border-zinc-100 pb-1.5 text-xl font-semibold text-zinc-900;
	}
	.markdown :deep(h3) {
		@apply mt-5 mb-2 text-base font-semibold text-zinc-900;
	}
	.markdown :deep(h4),
	.markdown :deep(h5),
	.markdown :deep(h6) {
		@apply mt-4 mb-2 text-sm font-semibold text-zinc-900;
	}
	.markdown :deep(p),
	.markdown :deep(ul),
	.markdown :deep(ol),
	.markdown :deep(blockquote),
	.markdown :deep(pre),
	.markdown :deep(table) {
		@apply mb-3;
	}
	.markdown :deep(ul) {
		@apply list-disc pl-6;
	}
	.markdown :deep(ol) {
		@apply list-decimal pl-6;
	}
	.markdown :deep(li) {
		@apply my-0.5;
	}
	.markdown :deep(li:has(> input[type='checkbox'])) {
		@apply list-none;
	}
	.markdown :deep(a) {
		@apply text-zinc-900 underline underline-offset-2 hover:text-zinc-600;
	}
	.markdown :deep(code) {
		@apply rounded bg-zinc-100 px-1 py-0.5 font-mono text-[12px];
	}
	.markdown :deep(pre) {
		@apply overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2;
	}
	.markdown :deep(pre code) {
		@apply bg-transparent p-0;
	}
	.markdown :deep(blockquote) {
		@apply border-l-4 border-zinc-200 pl-4 text-zinc-600;
	}
	.markdown :deep(hr) {
		@apply my-6 border-zinc-200;
	}
	.markdown :deep(table) {
		@apply block w-max max-w-full overflow-x-auto border-collapse text-[12px];
	}
	.markdown :deep(th),
	.markdown :deep(td) {
		@apply border border-zinc-200 px-2.5 py-1 text-left;
	}
	.markdown :deep(th) {
		@apply bg-zinc-50 font-semibold;
	}
	.markdown :deep(img) {
		@apply inline max-w-full;
	}
</style>
