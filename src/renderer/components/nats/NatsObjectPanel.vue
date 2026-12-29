<script setup lang="ts">
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Download, Loader2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { NatsObjectRow, NatsObjectStoreRow } from '../../../shared/nats';
	import { formatBytes, formatCount } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import { formatStamp } from '../kafka/kafkaFormat';
	import { ageText } from './natsFormat';

	/** An object store: its objects with size and time, each one can be saved to a file (reading only). */
	const props = defineProps<{ connection: Connection; bucket: string; row: NatsObjectStoreRow | null; tick: number }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();

	const objects = ref<NatsObjectRow[] | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const bucket = props.bucket;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'objects', bucket });
			if (result.op === 'objects' && bucket === props.bucket) objects.value = result.objects;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.bucket],
		() => {
			objects.value = null;
			void load();
		},
	);

	const saving = ref<string | null>(null);
	async function download(o: NatsObjectRow): Promise<void> {
		if (saving.value) return;
		saving.value = o.name;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'objectDownload', bucket: props.bucket, name: o.name });
			if (result.op === 'objectDownload' && result.path) showToast(t('nats.objects.saved', { name: o.name, size: formatBytes(result.bytes) }), 'success', 3000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			saving.value = null;
		}
	}

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="bucket">{{ bucket }}</h2>
				<p v-if="row" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span v-if="objects">{{ t('nats.objects.countN', { n: formatCount(objects.length) }, objects.length) }}</span>
					<span>{{ formatBytes(row.bytes) }}</span>
					<span>{{ t('nats.kv.ttl', { ttl: ageText(row.ttlMs, t('nats.forever')) }) }}</span>
				</p>
			</div>
			<button type="button" class="icon-button" :title="t('nats.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!objects" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>
		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<p v-if="row?.description" class="px-4 pt-4 text-xs text-zinc-600" data-selectable>{{ row.description }}</p>
			<p v-if="!objects.length" class="px-4 py-10 text-center text-xs text-zinc-400">{{ t('nats.objects.empty') }}</p>
			<ul v-else class="py-1 text-xs">
				<li v-for="o in objects" :key="o.name" class="group mx-1 flex h-10 items-center gap-3 rounded-md px-3 hover:bg-zinc-50">
					<span class="min-w-0 flex-1">
						<span class="block truncate font-mono text-zinc-900" :title="o.description ? `${o.name} · ${o.description}` : o.name">{{ o.name }}</span>
						<span class="block truncate text-[11px] text-zinc-400 tabular-nums">{{ o.mtime ? formatStamp(o.mtime) : '—' }} · {{ t('nats.objects.chunksN', { n: o.chunks }, o.chunks) }}</span>
					</span>
					<span class="shrink-0 text-zinc-500 tabular-nums">{{ formatBytes(o.size) }}</span>
					<button type="button" class="icon-button" :title="t('nats.objects.download')" :disabled="!!saving" @click="download(o)">
						<Loader2 v-if="saving === o.name" class="size-3.5 animate-spin" /><Download v-else class="size-3.5" />
					</button>
				</li>
			</ul>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
	}
</style>
