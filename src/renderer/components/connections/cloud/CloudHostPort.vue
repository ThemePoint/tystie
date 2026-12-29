<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { isServerPlatform } from '../../../../shared/platforms';
	import { useConnectionForm } from '../formContext';

	/** Host + port row shared by host-addressed cloud providers; an empty port means the platform default. */
	defineProps<{ label: string; placeholder: string }>();
	const host = defineModel<string>('host', { required: true });
	const port = defineModel<string>('port', { required: true });

	const { t } = useI18n();
	const { platform, shown } = useConnectionForm();
	const defaultPort = computed(() => (isServerPlatform(platform.value) ? String(platform.value.defaultPort) : ''));
</script>

<template>
	<div class="grid grid-cols-[1fr_6rem] gap-3">
		<label class="block min-w-0">
			<span class="field-label">{{ label }}</span>
			<input v-model="host" class="field-input font-mono text-xs" spellcheck="false" autocomplete="off" :placeholder="placeholder" :aria-invalid="!!shown('host')" />
			<p v-if="shown('host')" class="field-error">{{ shown('host') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.port') }}</span>
			<input v-model="port" class="field-input tabular-nums" inputmode="numeric" :placeholder="defaultPort" :aria-invalid="!!shown('port')" />
		</label>
	</div>
	<p v-if="shown('port')" class="field-error -mt-3">{{ shown('port') }}</p>
</template>
