<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Search, WrapText } from 'lucide-vue-next';
	import type { QueryResult } from '../../../shared/ipc';
	import { formatCount } from '../../format';

	/**
	 * Loki's log lines as a log: time, level, the line, and its labels when opened. A filter narrows
	 * what is shown (on the lines already read, nothing is asked again). Lines are long, so only the
	 * first few hundred are drawn until more are asked for.
	 */
	const props = defineProps<{ result: QueryResult }>();
	const { t } = useI18n();

	/** Lines drawn at first, and added per "more". */
	const PAGE = 300;

	interface Line {
		index: number;
		time: string;
		line: string;
		labels: [string, string][];
		metadata: [string, string][];
		level: string;
	}

	/** `{a="1", b="x \"y\""}` back into pairs. */
	function parseLabels(text: string | null | undefined): [string, string][] {
		const out: [string, string][] = [];
		for (const m of (text ?? '').matchAll(/([A-Za-z_][\w.]*)="((?:[^"\\]|\\.)*)"/g)) out.push([m[1], m[2].replace(/\\(.)/g, '$1')]);
		return out;
	}
	/** The level from the labels Loki sets (`level`, `detected_level`), else from the line. */
	function levelOf(labels: [string, string][], line: string): string {
		const own = labels.find(([k]) => k === 'level' || k === 'detected_level' || k === 'severity' || k === 'lvl')?.[1];
		const word = (own ?? /\b(level|lvl|severity)["=: ]+"?(\w+)/i.exec(line)?.[2] ?? /\b(ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|CRITICAL)\b/.exec(line)?.[1] ?? '').toLowerCase();
		if (/^(err|error|fatal|crit|critical|panic|alert|emerg)/.test(word)) return 'error';
		if (/^warn/.test(word)) return 'warn';
		if (/^info|^notice/.test(word)) return 'info';
		if (/^(debug|trace)/.test(word)) return 'debug';
		return word ? 'other' : '';
	}

	const lines = computed<Line[]>(() => {
		const c = props.result.columns;
		const at = (name: string): number => c.indexOf(name);
		const [ti, li, la, me] = [at('time'), at('line'), at('labels'), at('metadata')];
		return props.result.rows.map((row, index) => {
			const labels = parseLabels(row[la]);
			const line = row[li] ?? '';
			return { index, time: row[ti] ?? '', line, labels, metadata: me >= 0 ? parseLabels(row[me]) : [], level: levelOf(labels, line) };
		});
	});

	const filter = ref<string>('');
	const wrap = ref<boolean>(false);
	const open = ref<Set<number>>(new Set());
	const limit = ref<number>(PAGE);
	watch(
		() => props.result,
		() => {
			open.value = new Set();
			limit.value = PAGE;
		},
	);
	const matching = computed(() => {
		const needle = filter.value.trim().toLowerCase();
		return needle ? lines.value.filter(l => l.line.toLowerCase().includes(needle) || l.labels.some(([k, v]) => `${k}=${v}`.toLowerCase().includes(needle))) : lines.value;
	});
	const shown = computed(() => matching.value.slice(0, limit.value));
	function toggle(i: number): void {
		const next = new Set(open.value);
		if (next.has(i)) next.delete(i);
		else next.add(i);
		open.value = next;
	}

	/** Local time with milliseconds: log lines often share a second. */
	function timeText(iso: string): string {
		const d = new Date(iso);
		if (Number.isNaN(d.getTime())) return iso;
		const pad = (n: number, w: number = 2): string => String(n).padStart(w, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
	}
	/** Labels worth showing beside the line: those that differ between the lines read. */
	const varying = computed(() => {
		const values = new Map<string, Set<string>>();
		for (const l of lines.value) for (const [k, v] of l.labels) (values.get(k) ?? values.set(k, new Set()).get(k)!).add(v);
		return new Set([...values.entries()].filter(([k, set]) => set.size > 1 && !['level', 'detected_level'].includes(k)).map(([k]) => k));
	});
	/** At most two varying labels, each value once (app and service_name often say the same). */
	function chipsOf(labels: [string, string][]): [string, string][] {
		const seen = new Set<string>();
		return labels.filter(([k, v]) => varying.value.has(k) && !seen.has(v) && seen.add(v)).slice(0, 2);
	}
	const LEVEL: Record<string, string> = { error: 'bg-rose-500', warn: 'bg-amber-500', info: 'bg-sky-500', debug: 'bg-zinc-300', other: 'bg-zinc-400' };
	const copy = (text: string): void => void navigator.clipboard.writeText(text);
</script>

<template>
	<div class="flex h-full min-h-0 flex-col bg-white" role="region" data-testid="result-logs" :aria-label="t('timeseries.logs.view')">
		<div class="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-200 px-3">
			<label class="relative flex w-64 items-center">
				<Search class="pointer-events-none absolute left-2 size-3.5 text-zinc-400" />
				<input
					v-model="filter"
					type="search"
					class="h-7 w-full rounded-md border border-zinc-200 bg-white pr-2 pl-7 text-xs outline-none placeholder:text-zinc-400 focus:border-zinc-400"
					:placeholder="t('timeseries.logs.filter')"
					spellcheck="false"
					@keydown.esc.stop="filter = ''"
				/>
			</label>
			<button type="button" class="tool" :aria-pressed="wrap" :title="t('timeseries.logs.wrap')" @click="wrap = !wrap"><WrapText class="size-3.5" /></button>
			<span class="ml-auto text-[11px] text-zinc-500 tabular-nums">{{
				filter.trim() ? t('timeseries.logs.shown', { shown: formatCount(matching.length), n: formatCount(lines.length) }) : t('timeseries.logs.lines', { n: formatCount(lines.length) }, lines.length)
			}}</span>
		</div>
		<div class="min-h-0 flex-1 overflow-auto font-mono text-xs" data-selectable>
			<p v-if="!lines.length" class="py-10 text-center font-sans text-zinc-400">{{ t('timeseries.logs.none') }}</p>
			<div v-for="l in shown" :key="l.index" class="border-b border-zinc-100">
				<div class="log-row" :class="{ 'items-start': wrap }" @click="toggle(l.index)">
					<ChevronRight class="mt-px size-3.5 shrink-0 text-zinc-300 transition-transform" :class="{ 'rotate-90': open.has(l.index) }" />
					<span class="mt-[5px] size-1.5 shrink-0 rounded-full" :class="LEVEL[l.level] ?? 'bg-transparent'" :title="l.level" />
					<span class="w-[11.5rem] shrink-0 text-zinc-400 tabular-nums">{{ timeText(l.time) }}</span>
					<span v-for="[k, v] in chipsOf(l.labels)" :key="k" class="max-w-40 shrink-0 truncate rounded bg-zinc-100 px-1 font-sans text-[11px] text-zinc-600" :title="`${k}=${v}`">{{ v }}</span>
					<span class="min-w-0 flex-1 text-zinc-800" :class="wrap ? 'break-all whitespace-pre-wrap' : 'truncate whitespace-pre'">{{ l.line }}</span>
				</div>
				<div v-if="open.has(l.index)" class="flex flex-col gap-2 bg-zinc-50/70 py-2 pr-3 pl-10">
					<pre class="break-all whitespace-pre-wrap text-zinc-800">{{ l.line }}</pre>
					<div class="flex flex-wrap items-center gap-1.5 font-sans">
						<span class="text-[11px] text-zinc-500">{{ t('timeseries.logs.labels') }}</span>
						<span v-for="[k, v] in l.labels" :key="k" class="rounded border border-zinc-200 bg-white px-1.5 font-mono text-[11px] text-zinc-700"
							><span class="text-zinc-400">{{ k }}=</span>{{ v }}</span
						>
					</div>
					<div v-if="l.metadata.length" class="flex flex-wrap items-center gap-1.5 font-sans">
						<span class="text-[11px] text-zinc-500">{{ t('timeseries.logs.metadata') }}</span>
						<span v-for="[k, v] in l.metadata" :key="k" class="rounded border border-zinc-200 bg-white px-1.5 font-mono text-[11px] text-zinc-700"
							><span class="text-zinc-400">{{ k }}=</span>{{ v }}</span
						>
					</div>
					<button type="button" class="flex h-6 items-center gap-1 self-start rounded px-1.5 font-sans text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click.stop="copy(l.line)">
						<Copy class="size-3.5" />{{ t('timeseries.logs.copy') }}
					</button>
				</div>
			</div>
			<button v-if="matching.length > shown.length" type="button" class="h-9 w-full font-sans text-xs text-zinc-500 hover:bg-zinc-50 hover:text-zinc-900" @click="limit += PAGE">
				{{ t('timeseries.logs.shown', { shown: formatCount(shown.length), n: formatCount(matching.length) }) }} · +{{ PAGE }}
			</button>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
	.tool[aria-pressed='true'] {
		@apply bg-zinc-100 text-zinc-900;
	}
	.log-row {
		@apply flex min-h-7 cursor-default items-center gap-2 px-2 py-1 hover:bg-zinc-50;
	}
</style>
