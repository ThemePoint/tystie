<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { BrokerExchangeRow, BrokerQueueRow, ShovelEnd } from '../../../shared/broker';
	import UiSelect from '../ui/UiSelect.vue';

	/** One side of a new shovel: here or on another server, a queue or an exchange (with routing key). */
	const props = defineProps<{ legend: string; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const end = defineModel<ShovelEnd>({ required: true });
	/** On another server: the URI is typed, and so is the name (its queues are not known here). */
	const remote = defineModel<boolean>('remote', { required: true });
	const { t } = useI18n();

	const set = (patch: Partial<ShovelEnd>): void => {
		end.value = { ...end.value, ...patch };
	};
	const options = computed(() =>
		end.value.kind === 'queue' ? props.queues.map(q => ({ value: q.name, label: q.name })) : [{ value: '', label: t('broker.defaultExchange') }, ...props.exchanges.map(x => ({ value: x.name, label: `${x.name} (${x.type})` }))],
	);
	const uriError = computed(() => (remote.value && end.value.uri && !/^amqps?:\/\/[^/]/.test(end.value.uri) ? t('broker.shovels.badUri') : ''));
</script>

<template>
	<fieldset class="flex flex-col gap-2">
		<legend class="field-label">{{ legend }}</legend>
		<div class="flex gap-1.5">
			<button v-for="r in [false, true]" :key="String(r)" type="button" class="seg" :class="{ chosen: remote === r }" @click="((remote = r), set({ uri: '', name: '' }))">
				{{ r ? t('broker.shovels.remote') : t('broker.shovels.here') }}
			</button>
			<span class="w-3" />
			<button v-for="k in ['queue', 'exchange'] as const" :key="k" type="button" class="seg" :class="{ chosen: end.kind === k }" @click="set({ kind: k, name: '', key: '' })">
				{{ k === 'queue' ? t('broker.queue') : t('broker.exchange') }}
			</button>
		</div>
		<template v-if="remote">
			<input
				:value="end.uri"
				class="field-input font-mono text-xs"
				spellcheck="false"
				placeholder="amqps://user:password@host:5671/vhost"
				:aria-label="t('broker.shovels.uri')"
				:aria-invalid="!!uriError"
				@input="set({ uri: ($event.target as HTMLInputElement).value.trim() })"
			/>
			<p v-if="uriError" class="field-error">{{ uriError }}</p>
		</template>
		<div class="flex gap-2">
			<div class="min-w-0 flex-1">
				<input
					v-if="remote"
					:value="end.name"
					class="field-input font-mono text-xs"
					spellcheck="false"
					:placeholder="end.kind === 'queue' ? 'orders' : t('broker.exchange')"
					:aria-label="t('broker.dashboard.name')"
					@input="set({ name: ($event.target as HTMLInputElement).value })"
				/>
				<UiSelect
					v-else
					:model-value="end.name"
					variant="field"
					block
					searchable
					:options="options"
					:label="t('broker.dashboard.name')"
					:placeholder="end.kind === 'queue' ? t('broker.shovels.pickQueue') : undefined"
					@update:model-value="v => set({ name: String(v) })"
				/>
			</div>
			<input
				v-if="end.kind === 'exchange'"
				:value="end.key"
				class="field-input w-40! font-mono text-xs"
				spellcheck="false"
				:placeholder="t('broker.routingKey')"
				:aria-label="t('broker.routingKey')"
				@input="set({ key: ($event.target as HTMLInputElement).value })"
			/>
		</div>
	</fieldset>
</template>

<style scoped>
	@reference '../../style.css';

	.seg {
		@apply h-7 rounded-md border border-zinc-200 px-2.5 text-xs text-zinc-600 hover:border-zinc-300 hover:text-zinc-900;
	}
	.seg.chosen {
		@apply border-zinc-900 bg-zinc-50 font-medium text-zinc-900;
	}
</style>
