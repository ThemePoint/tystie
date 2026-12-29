<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Languages } from 'lucide-vue-next';
	import UiSelect from './UiSelect.vue';
	import { LOCALE_NAMES, type Locale } from '../../../shared/i18n';
	import { setLocale } from '../../i18n';

	const { t, locale } = useI18n();

	const options = (Object.keys(LOCALE_NAMES) as Locale[]).map(code => ({ value: code, label: LOCALE_NAMES[code] }));
	const current = computed<Locale>({
		get: () => locale.value as Locale,
		set: next => void setLocale(next),
	});
</script>

<template>
	<UiSelect v-model="current" :options="options" :label="t('auth.language')" align="right">
		<template #icon><Languages class="size-3.5 text-zinc-400" /></template>
	</UiSelect>
</template>
