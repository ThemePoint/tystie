<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { LoaderCircle } from 'lucide-vue-next';
	import type { ConnectionStatus } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import { computed } from 'vue';
	import { missingToolIn } from '../../../shared/cliTools';
	import { useCliTools } from '../../composables/useCliTools';

	/** Placeholder inside cards that need a live connection; connects, or stops a connect that hangs. */
	const props = defineProps<{ status: ConnectionStatus; connectionId: string }>();
	const { t } = useI18n();
	const { connect, disconnect, sessions } = useExplorer();
	const { openToolSettings } = useCliTools();
	/** The last attempt failed because a CLI is missing (kubectl, aws, gcloud, …): the way to the settings. */
	const missingTool = computed(() => (props.status === 'error' ? missingToolIn(sessions.get(props.connectionId)?.error) : null));
</script>

<template>
	<div class="flex h-full min-h-24 flex-col items-center justify-center gap-2 text-center text-xs text-zinc-400">
		<template v-if="status === 'connecting'">
			<span class="inline-flex items-center gap-1.5"><LoaderCircle class="size-3.5 animate-spin" /> {{ t('status.connecting') }}</span>
			<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="disconnect(props.connectionId)">{{ t('overview.cancelConnect') }}</button>
		</template>
		<template v-else-if="missingTool">
			{{ t('cliTools.connectMissing', { tool: missingTool }) }}
			<span class="flex items-center gap-3">
				<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="openToolSettings">{{ t('cliTools.open') }}</button>
				<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="connect(props.connectionId)">{{ t('overview.notConnected.action') }}</button>
			</span>
		</template>
		<template v-else>
			{{ t('overview.notConnected.hint') }}
			<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="connect(props.connectionId)">{{ t('overview.notConnected.action') }}</button>
		</template>
	</div>
</template>
