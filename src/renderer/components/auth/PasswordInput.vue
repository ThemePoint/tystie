<script setup lang="ts">
	import { onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Eye, EyeOff } from 'lucide-vue-next';

	const model = defineModel<string>({ required: true });
	const props = defineProps<{ label: string; autofocus?: boolean; autocomplete: 'new-password' | 'current-password'; invalid?: boolean; compact?: boolean; placeholder?: string }>();
	const { t } = useI18n();

	const visible = ref<boolean>(false);
	const input = ref<HTMLInputElement | null>(null);
	onMounted(() => props.autofocus && input.value?.focus());
</script>

<template>
	<label class="block">
		<span class="mb-1.5 block text-xs font-medium text-zinc-600">{{ label }}</span>
		<span class="flex items-center rounded-lg border bg-white pr-1 focus-within:border-zinc-500" :class="[invalid ? 'border-rose-300' : 'border-zinc-200', compact ? 'h-9' : 'h-10']">
			<input ref="input" v-model="model" :type="visible ? 'text' : 'password'" :autocomplete="autocomplete" :placeholder="placeholder" spellcheck="false" class="h-full min-w-0 flex-1 bg-transparent px-3 outline-none" />
			<button type="button" tabindex="-1" class="grid size-7 place-items-center rounded-md text-zinc-400 hover:text-zinc-700" :title="t(visible ? 'auth.hidePassword' : 'auth.showPassword')" @mousedown.prevent @click="visible = !visible">
				<component :is="visible ? EyeOff : Eye" class="size-4" />
			</button>
		</span>
	</label>
</template>
