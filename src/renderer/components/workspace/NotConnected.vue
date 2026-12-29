<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { LoaderCircle } from 'lucide-vue-next';
	import type { ConnectionStatus } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';

	/** Placeholder inside cards that need a live connection; connects, or stops a connect that hangs. */
	const props = defineProps<{ status: ConnectionStatus; connectionId: string }>();
	const { t } = useI18n();
	const { connect, disconnect } = useExplorer();
</script>

<template>
	<div class="flex h-full min-h-24 flex-col items-center justify-center gap-2 text-center text-xs text-zinc-400">
		<template v-if="status === 'connecting'">
			<span class="inline-flex items-center gap-1.5"><LoaderCircle class="size-3.5 animate-spin" /> {{ t('status.connecting') }}</span>
			<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="disconnect(props.connectionId)">{{ t('overview.cancelConnect') }}</button>
		</template>
		<template v-else>
			{{ t('overview.notConnected.hint') }}
			<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="connect(props.connectionId)">{{ t('overview.notConnected.action') }}</button>
		</template>
	</div>
</template>
