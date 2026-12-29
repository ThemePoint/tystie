<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Copy, FolderOpen } from 'lucide-vue-next';
	import type { ConnectionStatus, LogEntry } from '../../../shared/ipc';
	import StatusDot from '../ui/StatusDot.vue';
	import { useLogs } from '../../composables/useLogs';
	import { asText, clockTime, groupAttempts, offset, type Attempt } from './attempts';

	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();
	const { entries, openFile } = useLogs();

	const own = computed(() => entries.value.filter(e => e.connectionId === props.connectionId));
	const grouped = computed(() => groupAttempts(own.value));
	const items = computed(() => grouped.value.slice(0, 30));
	const attemptCount = computed(() => grouped.value.filter(i => i.kind === 'attempt').length);

	const OUTCOME_STATUS: Record<Attempt['outcome'], ConnectionStatus> = { running: 'connecting', done: 'connected', fail: 'error' };
	const MARKER: Record<string, string> = { ok: 'bg-emerald-500', done: 'bg-emerald-500', fail: 'bg-danger', info: 'border border-zinc-300 bg-white' };
	const target = (a: Attempt): string => a.started.text.replace(/^connecting to /, '');
	const duration = (a: Attempt): string => {
		const end = a.steps.at(-1);
		return end && a.outcome !== 'running' ? offset(a.started, end).slice(1) : '';
	};
	const tone = (e: LogEntry): string => (e.step === 'fail' || e.level === 'error' ? 'text-danger' : e.level === 'warn' ? 'text-amber-700' : 'text-zinc-700');

	const copied = ref<boolean>(false);
	async function copyAll(): Promise<void> {
		await navigator.clipboard.writeText(asText(own.value));
		copied.value = true;
		setTimeout(() => (copied.value = false), 1500);
	}
</script>

<template>
	<div class="flex max-w-4xl flex-col gap-4">
		<div class="flex items-center gap-2">
			<h2 class="text-[15px] font-medium">{{ t('logs.attempts') }}</h2>
			<span class="text-xs text-zinc-400 tabular-nums">{{ attemptCount || '' }}</span>
			<span class="ml-auto" />
			<button type="button" class="log-action" :disabled="own.length === 0" @click="copyAll"> <component :is="copied ? Check : Copy" class="size-3.5" /> {{ copied ? t('logs.copied') : t('logs.copy') }} </button>
			<button type="button" class="log-action" @click="openFile"><FolderOpen class="size-3.5" /> {{ t('logs.openFile') }}</button>
		</div>

		<p v-if="attemptCount === 0" class="rounded-xl border border-dashed border-zinc-200 px-4 py-8 text-center text-zinc-400">{{ t('logs.emptyConnection') }}</p>

		<template v-for="item in items" :key="item.kind === 'attempt' ? item.id : item.entry.id">
			<!-- Events before the first attempt, e.g. "Connection created". -->
			<p v-if="item.kind === 'entry'" class="flex gap-3 px-4 text-zinc-500" data-selectable>
				<span class="font-mono text-xs leading-5 text-zinc-400 tabular-nums">{{ clockTime(item.entry.time) }}</span>
				<span :class="tone(item.entry)">{{ item.entry.text }}</span>
			</p>

			<article v-else class="rounded-xl border border-zinc-200" data-selectable>
				<header class="flex h-11 items-center gap-2.5 border-b border-zinc-100 px-4">
					<StatusDot :status="OUTCOME_STATUS[item.outcome]" />
					<span class="shrink-0 font-medium" :class="item.outcome === 'fail' ? 'text-danger' : ''">{{ t(`logs.attempt.${item.outcome}`) }}</span>
					<span class="min-w-0 truncate text-zinc-500" :title="target(item)">{{ target(item) }}</span>
					<span class="ml-auto shrink-0 font-mono text-xs text-zinc-400 tabular-nums"
						>{{ clockTime(item.started.time) }}<template v-if="duration(item)"> · {{ duration(item) }}</template></span
					>
				</header>

				<ol class="steps">
					<li v-for="step in item.steps" :key="step.id" class="step">
						<span class="marker" :class="MARKER[step.step ?? 'info']" />
						<span class="min-w-0 break-words" :class="tone(step)">{{ step.text }}</span>
						<span class="shrink-0 font-mono text-xs text-zinc-400 tabular-nums">{{ offset(item.started, step) }}</span>
					</li>
				</ol>

				<template v-if="item.diagnosis.length">
					<div class="px-4 pt-1 text-xs text-zinc-500">{{ t('logs.diagnosis') }}</div>
					<ol class="steps">
						<li v-for="step in item.diagnosis" :key="step.id" class="step">
							<span class="marker" :class="MARKER[step.step ?? 'info']" />
							<span class="min-w-0 break-words" :class="tone(step)">{{ step.text }}</span>
							<span class="shrink-0 font-mono text-xs text-zinc-400 tabular-nums">{{ offset(item.started, step) }}</span>
						</li>
					</ol>
				</template>

				<div v-if="item.conclusion" class="mx-4 mb-4 rounded-lg bg-zinc-50 px-3 py-2.5">
					<div class="text-xs text-zinc-500">{{ t('logs.conclusion') }}</div>
					<p class="mt-0.5 leading-relaxed whitespace-pre-line text-zinc-800">{{ item.conclusion.text }}</p>
				</div>

				<!-- What happened later in this session: disconnected, settings changed, … -->
				<ul v-if="item.after.length" class="flex flex-col gap-1 border-t border-zinc-100 px-4 py-2.5">
					<li v-for="entry in item.after" :key="entry.id" class="flex gap-3">
						<span class="font-mono text-xs leading-5 text-zinc-400 tabular-nums">{{ clockTime(entry.time) }}</span>
						<span class="min-w-0 break-words" :class="entry.level === 'info' ? 'text-zinc-500' : tone(entry)">{{ entry.text }}</span>
					</li>
				</ul>
			</article>
		</template>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.log-action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40;
	}
	/* A thin rail through the markers ties the steps of one attempt together. */
	.steps {
		@apply relative flex flex-col px-4 py-3;
	}
	.steps::before {
		@apply absolute top-5 bottom-5 left-[19px] w-px bg-zinc-200;
		content: '';
	}
	.step {
		@apply relative grid grid-cols-[1fr_auto] items-start gap-x-3 py-1 pl-6 leading-5;
	}
	.marker {
		@apply absolute top-[10px] left-0 size-2 rounded-full ring-2 ring-white;
	}
</style>
