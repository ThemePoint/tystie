<script setup lang="ts">
	import { ref, watch } from 'vue';
	import UiDialog from './UiDialog.vue';
	import { useConfirm } from '../../composables/useConfirm';

	const { pending, settle } = useConfirm();

	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	/** The answer is given right away; the dialog then plays its closing animation. */
	let answer = false;
	/** What was typed for `typeToConfirm`. */
	const typed = ref<string>('');
	// Every question starts unanswered: Escape or a click outside mean "cancel".
	watch(pending, () => {
		answer = false;
		typed.value = '';
	});
	const confirmable = (): boolean => !pending.value?.typeToConfirm || typed.value.trim() === pending.value.typeToConfirm;
	function answerWith(ok: boolean): void {
		answer = ok;
		dialog.value?.close();
	}
</script>

<template>
	<UiDialog v-if="pending" ref="dialog" :title="pending.title" :close-label="pending.cancelLabel" width="max-w-sm" alert @close="settle(answer)">
		<p v-if="pending.message">{{ pending.message }}</p>
		<p v-if="pending.detail" class="mt-3 rounded-md bg-zinc-50 px-2.5 py-2 font-mono text-xs break-all text-zinc-700" data-selectable>{{ pending.detail }}</p>
		<label v-if="pending.typeToConfirm" class="mt-3 block text-xs text-zinc-600">
			<span class="mb-1 block">{{ pending.typeLabel }}</span>
			<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="pending.typeToConfirm" @keydown.enter.prevent="confirmable() && answerWith(true)" />
		</label>
		<template #footer>
			<button type="button" class="btn-secondary" autofocus @click="answerWith(false)">{{ pending.cancelLabel }}</button>
			<button type="button" :class="pending.destructive ? 'btn-danger' : 'btn-primary'" :disabled="!confirmable()" @click="answerWith(true)">{{ pending.confirmLabel }}</button>
		</template>
	</UiDialog>
</template>
