<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { MASTER_PASSWORD_RECOMMENDED } from '../../../shared/ipc';

	const props = defineProps<{ password: string }>();
	const { t } = useI18n();

	/**
	 * Rough guidance, not a security guarantee: length counts most (passphrases), character
	 * variety a little. Anything below the recommended length is "weak".
	 */
	const score = computed((): 0 | 1 | 2 | 3 | 4 => {
		const length = [...props.password].length;
		if (length === 0) return 0;
		if (length < MASTER_PASSWORD_RECOMMENDED) return 1;
		const variety = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(props.password)).length;
		const points = 1 + (length >= 16 ? 1 : 0) + (length >= 20 ? 1 : 0) + (variety >= 3 ? 1 : 0);
		return Math.min(4, points) as 1 | 2 | 3 | 4;
	});

	const LEVELS = ['weak', 'weak', 'fair', 'good', 'strong'] as const;
	const COLORS = ['bg-zinc-200', 'bg-rose-500', 'bg-amber-500', 'bg-emerald-500', 'bg-emerald-600'];
</script>

<template>
	<div class="mt-2">
		<div class="flex gap-1">
			<span v-for="i in 4" :key="i" class="h-1 flex-1 rounded-full transition-colors" :class="i <= score ? COLORS[score] : 'bg-zinc-200'" />
		</div>
		<div class="mt-1.5 flex justify-between gap-3 text-xs text-zinc-500">
			<span>{{ t('auth.passwordHint', { n: MASTER_PASSWORD_RECOMMENDED }) }}</span>
			<span v-if="score > 0" class="shrink-0 font-medium" :class="score === 1 ? 'text-rose-600' : 'text-zinc-700'">{{ t('auth.strength.label', { level: t(`auth.strength.${LEVELS[score]}`) }) }}</span>
		</div>
	</div>
</template>
