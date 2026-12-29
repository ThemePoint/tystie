<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { ConnectionStatus } from '../../../shared/ipc';

	/** `detail`: shown on hover after the status, e.g. why connecting failed. */
	const props = defineProps<{ status: ConnectionStatus; detail?: string | null }>();
	const { t } = useI18n();

	const STYLE: Record<ConnectionStatus, string> = {
		connected: 'bg-emerald-500',
		connecting: 'bg-amber-400',
		error: 'bg-danger',
		disconnected: 'border border-zinc-300',
	};

	const title = computed(() => [t(`status.${props.status}`), props.detail].filter(Boolean).join(': '));
</script>

<template>
	<!-- The padding gives the tiny dot a hover target big enough to find. -->
	<span class="-m-1.5 grid shrink-0 place-items-center p-1.5" :title="title">
		<span class="size-1.5 rounded-full" :class="STYLE[status]" />
	</span>
</template>
