<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { LOCALE_NAMES, type Locale } from '../../../shared/i18n';
	import { setLocale } from '../../i18n';
	import { THEMES } from '../../../shared/ipc';
	import { setTheme, theme } from '../../composables/useTheme';
	import WriteSafetySettings from './WriteSafetySettings.vue';
	import UiSwitch from '../ui/UiSwitch.vue';
	import { editorLintEnabled } from '../query/editorLint';

	const { t, locale } = useI18n();
	const locales = Object.keys(LOCALE_NAMES) as Locale[];
</script>

<template>
	<div class="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('settings.general.language') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.general.languageHint') }}</div>
			</div>
			<div class="flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5">
				<button
					v-for="code in locales"
					:key="code"
					type="button"
					class="h-7 rounded-md px-3 font-medium"
					:class="locale === code ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200' : 'text-zinc-500 hover:text-zinc-800'"
					@click="setLocale(code)"
				>
					{{ LOCALE_NAMES[code] }}
				</button>
			</div>
		</div>
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('settings.general.theme') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.general.themeHint') }}</div>
			</div>
			<div class="flex rounded-lg border border-zinc-200 bg-zinc-50 p-0.5">
				<button
					v-for="option in THEMES"
					:key="option"
					type="button"
					class="h-7 rounded-md px-3 font-medium"
					:class="theme === option ? 'bg-white text-zinc-900 shadow-xs ring-1 ring-zinc-200' : 'text-zinc-500 hover:text-zinc-800'"
					@click="setTheme(option)"
				>
					{{ t(`settings.general.themes.${option}`) }}
				</button>
			</div>
		</div>
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('editorLint.setting') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('editorLint.settingHint') }}</div>
			</div>
			<UiSwitch v-model="editorLintEnabled" :label="t('editorLint.setting')" />
		</div>
	</div>
	<WriteSafetySettings />
</template>
