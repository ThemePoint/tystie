<script setup lang="ts">
	import BrandPanel from './BrandPanel.vue';
	import CreateAccountForm from './CreateAccountForm.vue';
	import UnlockForm from './UnlockForm.vue';
	import SetupConnectionStep from './SetupConnectionStep.vue';
	import LanguageSelect from '../ui/LanguageSelect.vue';
	import { useSession } from '../../composables/useSession';

	const { phase } = useSession();
</script>

<template>
	<div class="relative flex h-full bg-white">
		<!-- Drag strip across the whole top, so the window can be moved; the traffic lights sit on the dark panel. -->
		<div class="app-drag absolute inset-x-0 top-0 h-12" />

		<BrandPanel class="w-[44%] max-w-xl shrink-0" />

		<section class="relative flex min-w-0 flex-1 flex-col">
			<div class="flex h-14 shrink-0 items-center justify-end px-5">
				<LanguageSelect class="app-no-drag relative z-10" />
			</div>

			<div class="grid flex-1 place-items-center overflow-y-auto px-8 pb-14">
				<div class="w-full max-w-sm">
					<CreateAccountForm v-if="phase === 'onboarding'" />
					<SetupConnectionStep v-else-if="phase === 'setup'" />
					<UnlockForm v-else />
				</div>
			</div>
		</section>
	</div>
</template>
