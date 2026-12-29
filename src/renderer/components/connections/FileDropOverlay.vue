<script setup lang="ts">
	import { onBeforeUnmount, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileDown } from 'lucide-vue-next';
	import { useView } from '../../composables/useView';
	import { showToast } from '../../composables/useToast';

	/**
	 * Drop a connection file (tystie export, DataGrip, DBeaver, pgAdmin, a list of URLs) anywhere on
	 * the window: it opens the import dialog with that file's connections. Text being dragged around
	 * (e.g. inside an editor) is left alone; only files count.
	 *
	 * The same for ⌘V anywhere outside a text field: copied data sources (DataGrip "Copy", a
	 * data-sources.json, connection URLs) open the import at its last step. Other text is ignored
	 * without a word, so pasting stays harmless.
	 */
	const { t } = useI18n();
	const { openImportDialog } = useView();
	const over = ref<boolean>(false);
	/** dragenter / dragleave fire for every child element; the overlay hides when the count is back at 0. */
	let depth = 0;
	const MAX_FILE = 5 * 1024 * 1024;

	const hasFiles = (event: DragEvent): boolean => !!event.dataTransfer?.types.includes('Files');

	function onEnter(event: DragEvent): void {
		if (!hasFiles(event)) return;
		event.preventDefault();
		depth++;
		over.value = true;
	}
	function onOver(event: DragEvent): void {
		if (!hasFiles(event)) return;
		// Without this the drop event never fires (and Chromium would try to open the file).
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
	}
	function onLeave(event: DragEvent): void {
		if (!hasFiles(event)) return;
		depth = Math.max(0, depth - 1);
		if (depth === 0) over.value = false;
	}
	async function onDrop(event: DragEvent): Promise<void> {
		if (!hasFiles(event)) return;
		event.preventDefault();
		depth = 0;
		over.value = false;
		const file = event.dataTransfer?.files[0];
		if (!file) return;
		if (file.size > MAX_FILE) return showToast(t('import.dropTooLarge'), 'error', 3000);
		try {
			const source = await window.api.imports.text(await file.text());
			if (!source?.candidates.length) return showToast(t('import.dropNothing', { file: file.name }), 'error', 3500);
			openImportDialog({ ...source, label: file.name, path: '' });
		} catch {
			showToast(t('import.dropNothing', { file: file.name }), 'error', 3500);
		}
	}

	/** Where pasting means typing: fields, editors, anything editable. */
	const editable = (target: EventTarget | null): boolean => target instanceof Element && !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .cm-editor');
	async function onPaste(event: ClipboardEvent): Promise<void> {
		if (event.defaultPrevented || editable(event.target) || editable(document.activeElement)) return;
		const text = event.clipboardData?.getData('text/plain') ?? '';
		if (!text.trim() || text.length > MAX_FILE) return;
		try {
			const source = await window.api.imports.text(text);
			if (source?.candidates.length) openImportDialog({ ...source, label: t('import.pasted'), path: '' });
		} catch {
			// Not something to import.
		}
	}

	onMounted(() => {
		window.addEventListener('paste', onPaste);
		window.addEventListener('dragenter', onEnter);
		window.addEventListener('dragover', onOver);
		window.addEventListener('dragleave', onLeave);
		window.addEventListener('drop', onDrop);
	});
	onBeforeUnmount(() => {
		window.removeEventListener('paste', onPaste);
		window.removeEventListener('dragenter', onEnter);
		window.removeEventListener('dragover', onOver);
		window.removeEventListener('dragleave', onLeave);
		window.removeEventListener('drop', onDrop);
	});
</script>

<template>
	<Transition enter-active-class="transition duration-100" enter-from-class="opacity-0" leave-active-class="transition duration-100" leave-to-class="opacity-0">
		<div v-if="over" class="pointer-events-none fixed inset-0 z-[200] grid place-items-center bg-white/70 p-6 backdrop-blur-[2px]">
			<div class="flex h-full w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-zinc-300">
				<span class="grid size-12 place-items-center rounded-xl bg-zinc-900 text-white shadow-sm"><FileDown class="size-5" /></span>
				<p class="text-[15px] font-medium text-zinc-900">{{ t('import.dropTitle') }}</p>
				<p class="text-xs text-zinc-500">{{ t('import.dropHint') }}</p>
			</div>
		</div>
	</Transition>
</template>
