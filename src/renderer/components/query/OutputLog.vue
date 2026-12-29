<script setup lang="ts">
	import { nextTick, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Copy, Eraser, Sparkle } from 'lucide-vue-next';
	import { copyToClipboard } from '../../composables/useClipboard';
	import type { OutputEntry } from './outputLog';

	/** `explainable`: failed statements offer "Explain the error with Copilot". */
	const props = defineProps<{ entries: OutputEntry[]; explainable?: boolean }>();
	const emit = defineEmits<{ clear: []; explain: [sql: string, message: string] }>();
	const { t } = useI18n();

	const time = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
	/** First line of the statement, without comments. */
	const firstLine = (sql: string): string =>
		sql
			.replace(/--[^\n]*/g, '')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.trim()
			.split('\n')[0]
			.trim();

	/** PostgreSQL's `(at character n)` as line and column of the statement. */
	function located(message: string, sql: string): string {
		const match = /\s\(at character (\d+)\)$/.exec(message);
		if (!match) return message;
		const before = sql.slice(0, Math.max(0, Number(match[1]) - 1)).split('\n');
		return `${message.slice(0, match.index)} · ${t('query.output.position', { line: before.length, column: before[before.length - 1].length + 1 })}`;
	}

	function message(entry: OutputEntry): string {
		switch (entry.kind) {
			case 'ok': {
				const ms = entry.ms.toLocaleString();
				if (entry.columns) return t('query.output.returned', { n: entry.rows.toLocaleString(), ms }, entry.rows) + (entry.truncated ? ` ${t('query.output.truncated')}` : '');
				if (entry.affected !== undefined) return t('query.output.affected', { n: entry.affected.toLocaleString(), ms }, entry.affected);
				return t('query.output.done', { ms });
			}
			case 'error':
				return located(entry.message, entry.sql);
			case 'plan':
				return entry.text;
			case 'note':
				return entry.key ? t(`query.output.${entry.key}`, entry.params ?? {}) : (entry.text ?? '');
		}
	}
	const prefix = (entry: OutputEntry): string => (entry.kind === 'ok' ? '' : t(`query.output.${entry.kind}`));
	const statementOf = (entry: OutputEntry): string => (entry.kind === 'ok' || entry.kind === 'error' ? firstLine(entry.sql) : '');

	function copyAll(): void {
		const text = props.entries.map(e => [time(e.at), (prefix(e) || 'ok').padEnd(5), message(e), statementOf(e) ? `  ${statementOf(e)}` : ''].join('  ').trimEnd()).join('\n');
		void copyToClipboard(text, t('query.output.copied'));
	}

	// Newest at the bottom: follows new lines unless the user scrolled up to read.
	const scroller = ref<HTMLElement | null>(null);
	let pinned = true;
	const onScroll = (): void => {
		const el = scroller.value;
		if (el) pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
	};
	const toBottom = (): void => {
		const el = scroller.value;
		if (el) el.scrollTop = el.scrollHeight;
	};
	watch(
		() => props.entries,
		() => {
			if (pinned) void nextTick(toBottom);
		},
	);
	onMounted(toBottom);
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-8 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3 text-xs text-zinc-400">
			<span class="tabular-nums">{{ t('query.output.lines', { n: entries.length }, entries.length) }}</span>
			<span class="ml-auto" />
			<button type="button" class="tool" :disabled="!entries.length" :title="t('query.output.copyAll')" @click="copyAll"><Copy class="size-3.5" /></button>
			<button type="button" class="tool" :disabled="!entries.length" :title="t('query.output.clear')" @click="emit('clear')"><Eraser class="size-3.5" /></button>
		</div>
		<div ref="scroller" class="min-h-0 flex-1 overflow-auto py-1.5 font-mono text-xs leading-6" data-selectable @scroll="onScroll">
			<p v-if="!entries.length" class="px-3 font-sans text-[13px] text-zinc-400">{{ t('query.empty') }}</p>
			<div v-for="entry in entries" :key="entry.id" class="flex items-start gap-3 px-3 hover:bg-zinc-50">
				<span class="w-16 shrink-0 text-zinc-400 tabular-nums">{{ time(entry.at) }}</span>
				<span class="flex h-6 w-10 shrink-0 items-center text-zinc-400">
					<Check v-if="entry.kind === 'ok'" class="size-3.5 text-emerald-600" />
					<template v-else>{{ prefix(entry) }}</template>
				</span>
				<span class="min-w-0 flex-1 break-words whitespace-pre-wrap" :class="entry.kind === 'error' ? 'text-danger' : entry.kind === 'ok' ? 'text-zinc-800' : 'text-zinc-600'">{{ message(entry) }}</span>
				<span v-if="statementOf(entry)" class="max-w-[40%] shrink-0 truncate text-zinc-400" :title="entry.kind === 'ok' || entry.kind === 'error' ? entry.sql : undefined">{{ statementOf(entry) }}</span>
				<button
					v-if="explainable && entry.kind === 'error'"
					type="button"
					class="grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
					:title="t('queryTools.explain.error')"
					:aria-label="t('queryTools.explain.error')"
					data-testid="explain-error"
					@click="emit('explain', entry.sql, entry.message)"
				>
					<Sparkle class="size-3.5" />
				</button>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
