<script setup lang="ts">
	import { onBeforeUnmount, onMounted } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeftRight, Layers, Logs, SlidersHorizontal, Sparkle, Tags, UserRound, Wrench, X } from 'lucide-vue-next';
	import GeneralSettings from './GeneralSettings.vue';
	import CategorySettings from './CategorySettings.vue';
	import EnvironmentSettings from './EnvironmentSettings.vue';
	import AccountSettings from './AccountSettings.vue';
	import TransferSettings from './TransferSettings.vue';
	import CopilotSettings from './CopilotSettings.vue';
	import ToolSettings from './ToolSettings.vue';
	import AppLogs from '../logs/AppLogs.vue';
	import { useView, type SettingsSection } from '../../composables/useView';

	const { t } = useI18n();
	const { settingsSection, closeSettings } = useView();

	const sections: { id: SettingsSection; icon: typeof Tags }[] = [
		{ id: 'general', icon: SlidersHorizontal },
		{ id: 'categories', icon: Tags },
		{ id: 'environments', icon: Layers },
		{ id: 'accounts', icon: UserRound },
		{ id: 'transfer', icon: ArrowLeftRight },
		{ id: 'copilot', icon: Sparkle },
		{ id: 'tools', icon: Wrench },
		{ id: 'logs', icon: Logs },
	];

	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape' && !(event.target instanceof HTMLInputElement)) closeSettings();
	}
	onMounted(() => window.addEventListener('keydown', onKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
	<div class="flex h-full">
		<nav class="w-52 shrink-0 border-r border-zinc-100 p-3">
			<h1 class="px-2 pt-2 pb-3 text-base font-semibold tracking-tight">{{ t('settings.title') }}</h1>
			<button
				v-for="section in sections"
				:key="section.id"
				type="button"
				class="flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left"
				:class="settingsSection === section.id ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-600 hover:bg-zinc-50'"
				@click="settingsSection = section.id"
			>
				<component :is="section.icon" class="size-4 text-zinc-400" />
				{{ t(`settings.sections.${section.id}`) }}
			</button>
		</nav>

		<div class="min-w-0 flex-1 overflow-y-auto">
			<div class="mx-auto max-w-3xl px-8 py-7">
				<div class="mb-5 flex items-start justify-between gap-4">
					<div>
						<h2 class="text-xl font-semibold tracking-tight">{{ t(`settings.sections.${settingsSection}`) }}</h2>
						<p class="mt-1 text-zinc-500">{{ t(`settings.${settingsSection}.subtitle`) }}</p>
					</div>
					<button type="button" :title="t('settings.close')" class="grid size-8 shrink-0 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" @click="closeSettings">
						<X class="size-4" />
					</button>
				</div>
				<GeneralSettings v-if="settingsSection === 'general'" />
				<CategorySettings v-else-if="settingsSection === 'categories'" />
				<EnvironmentSettings v-else-if="settingsSection === 'environments'" />
				<AccountSettings v-else-if="settingsSection === 'accounts'" />
				<TransferSettings v-else-if="settingsSection === 'transfer'" />
				<CopilotSettings v-else-if="settingsSection === 'copilot'" />
				<ToolSettings v-else-if="settingsSection === 'tools'" />
				<AppLogs v-else-if="settingsSection === 'logs'" />
			</div>
		</div>
	</div>
</template>
