<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, ShieldCheck, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { MOVE_FETCH_MAX, PEEK_MAX, type BrokerExchangeRow, type BrokerQueueRow, type MoveTarget } from '../../../shared/broker';
	import { formatCount } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * Moves the ready messages of a queue to another queue or an exchange, typically out of a
	 * dead-letter queue back to where they failed. The original queue is read from the messages'
	 * `x-death` header and suggested. Uses the shovel plugin when it is there (nothing can get lost),
	 * else fetch-and-publish, with a warning.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; source: string; ready: number; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const emit = defineEmits<{ close: []; moved: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const targets = computed(() => [
		...props.queues.filter(q => q.name !== props.source).map(q => ({ value: `queue:${q.name}`, label: q.name })),
		...props.exchanges.map(x => ({ value: `exchange:${x.name}`, label: `${x.name} (${t('broker.exchange')} · ${x.type})` })),
	]);
	const target = ref<string>('');
	const routingKey = ref<string>('');
	const targetOf = computed<MoveTarget | null>(() => {
		const cut = target.value.indexOf(':');
		if (cut < 0) return null;
		const name = target.value.slice(cut + 1);
		return target.value.startsWith('exchange:') ? { kind: 'exchange', name, routingKey: routingKey.value.trim() } : { kind: 'queue', name };
	});

	const all = ref<boolean>(true);
	const count = ref<string>('');
	const countValid = computed(() => all.value || (/^\d+$/.test(count.value.trim()) && Number(count.value) >= 1));

	// What the broker offers, and where the messages came from.
	const loading = ref<boolean>(true);
	const shovel = ref<boolean>(false);
	const origins = ref<{ queue: string; n: number }[]>([]);
	onMounted(async () => {
		const api = window.api.connections.broker;
		try {
			const [support, peek] = await Promise.all([
				api(props.connection.id, { op: 'moveSupport', vhost: props.vhost }),
				props.ready ? api(props.connection.id, { op: 'peek', vhost: props.vhost, name: props.source, count: Math.min(PEEK_MAX, props.ready) }) : null,
			]);
			shovel.value = support.op === 'moveSupport' && support.shovel;
			const counts = new Map<string, number>();
			if (peek?.op === 'peek')
				for (const m of peek.messages) {
					const death = (m.properties.headers as Record<string, unknown> | undefined)?.['x-death'];
					const queue = Array.isArray(death) ? String((death[0] as Record<string, unknown> | undefined)?.queue ?? '') : '';
					if (queue && queue !== props.source) counts.set(queue, (counts.get(queue) ?? 0) + 1);
				}
			origins.value = [...counts].map(([queue, n]) => ({ queue, n })).sort((a, b) => b.n - a.n);
			const first = origins.value.find(o => props.queues.some(q => q.name === o.queue));
			if (first && !target.value) target.value = `queue:${first.queue}`;
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	});

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	const amount = computed(() => (all.value ? props.ready : Math.min(Number(count.value) || 0, props.ready)));
	async function move(): Promise<void> {
		const to = targetOf.value;
		if (!to || !countValid.value || busy.value) return;
		busy.value = true;
		error.value = '';
		try {
			const result = await window.api.connections.broker(props.connection.id, {
				op: 'move',
				vhost: props.vhost,
				name: props.source,
				target: to,
				count: all.value ? null : Number(count.value),
				method: shovel.value ? 'shovel' : 'fetch',
			});
			if (result.op === 'move') showToast(result.pending ? t('broker.move.pending', { n: formatCount(result.moved), target: to.name }) : t('broker.move.done', { n: formatCount(result.moved), target: to.name }, result.moved), 'success', 4000);
			emit('moved');
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
			// Some may have moved before it stopped.
			emit('moved');
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('broker.move.title')" :close-label="t('broker.cancel')" width="max-w-lg" @close="emit('close')">
		<div v-if="loading" class="grid h-40 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>
		<form v-else class="flex flex-col gap-4" @submit.prevent="move">
			<i18n-t keypath="broker.move.from" tag="p" class="text-[13px] text-zinc-600">
				<template #queue
					><span class="font-mono text-zinc-900">{{ source }}</span></template
				>
				<template #n>{{ formatCount(ready) }}</template>
			</i18n-t>

			<div v-if="origins.length" class="text-xs text-zinc-600">
				<p class="mb-1.5">{{ t('broker.move.origins') }}</p>
				<div class="flex flex-wrap gap-1.5">
					<button
						v-for="o in origins"
						:key="o.queue"
						type="button"
						class="inline-flex h-7 items-center gap-1.5 rounded-md border px-2 font-mono transition-colors"
						:class="target === `queue:${o.queue}` ? 'border-zinc-900 bg-zinc-50 text-zinc-900' : 'border-zinc-200 text-zinc-600 hover:border-zinc-300'"
						@click="target = `queue:${o.queue}`"
					>
						{{ o.queue }}<span class="font-sans text-zinc-400 tabular-nums">{{ o.n }}</span>
					</button>
				</div>
			</div>

			<div>
				<span class="field-label">{{ t('broker.move.to') }}</span>
				<UiSelect v-model="target" variant="field" block searchable :options="targets" :placeholder="t('broker.move.pick')" :label="t('broker.move.to')" />
			</div>
			<label v-if="targetOf?.kind === 'exchange'" class="block">
				<span class="field-label">{{ t('broker.routingKey') }}</span>
				<input v-model="routingKey" class="field-input font-mono text-xs" spellcheck="false" :placeholder="t('broker.move.keepKey')" />
			</label>

			<fieldset class="flex flex-col gap-2 text-[13px] text-zinc-700">
				<legend class="field-label">{{ t('broker.move.howMany') }}</legend>
				<label class="flex items-center gap-2"><input v-model="all" type="radio" :value="true" class="accent-zinc-800" />{{ t('broker.move.all', { n: formatCount(ready) }) }}</label>
				<label class="flex items-center gap-2">
					<input v-model="all" type="radio" :value="false" class="accent-zinc-800" />{{ t('broker.move.first') }}
					<input v-model="count" class="field-input h-7 w-24 text-xs tabular-nums" inputmode="numeric" :disabled="all" :aria-invalid="!countValid" @focus="all = false" />
				</label>
			</fieldset>

			<p v-if="shovel" class="flex gap-2 text-xs text-zinc-500"><ShieldCheck class="mt-px size-3.5 shrink-0 text-emerald-600" />{{ t('broker.move.safe') }}</p>
			<div v-else class="flex gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
				<TriangleAlert class="mt-px size-3.5 shrink-0" />
				<div class="flex flex-col gap-1">
					<p>{{ t('broker.move.unsafe', { max: formatCount(MOVE_FETCH_MAX) }) }}</p>
					<p> {{ t('broker.move.enable') }} <code class="font-mono" data-selectable>rabbitmq-plugins enable rabbitmq_shovel rabbitmq_shovel_management</code> </p>
				</div>
			</div>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="loading || busy || !targetOf || !countValid || !ready" @click="move">
				<Loader2 v-if="busy" class="size-3.5 animate-spin" />{{ t(shovel ? 'broker.move.submit' : 'broker.move.submitUnsafe', { n: formatCount(amount) }, amount) }}
			</button>
		</template>
	</UiDialog>
</template>
