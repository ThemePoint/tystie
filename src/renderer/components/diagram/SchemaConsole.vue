<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Play, Square, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import SqlEditor from '../query/SqlEditor.vue';
	import ResultGrid from '../data/ResultGrid.vue';
	import { useGridActions } from '../data/useResultExport';
	import { useStatementRunner, type RunScope } from '../query/useStatementRunner';
	import ResultTabs from '../query/ResultTabs.vue';
	import { useExplorer } from '../../composables/useExplorer';
	import { formatCount } from '../../format';
	import { shortcut } from '../../keys';

	const props = defineProps<{ connection: Connection; live: boolean }>();
	const text = defineModel<string>({ required: true });
	defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const { schemas } = useExplorer();
	const { result, error, loading, cancelling, outcomes, activeIndex, active, execute, cancel } = useStatementRunner(() => props.connection);
	const selectionSize = ref<{ rows: number; cols: number } | null>(null);
	const grid = ref<InstanceType<typeof ResultGrid> | null>(null);
	const actions = useGridActions({ connection: () => props.connection, result: () => result.value, grid: () => grid.value, name: () => 'result', sql: () => active.value?.sql });
	const completion = computed(() => schemas.get(props.connection.id) ?? []);

	const run = (source: string, scope: RunScope, cursor: number): void => {
		if (props.live) void execute(source, scope, cursor);
	};
	const editor = ref<InstanceType<typeof SqlEditor> | null>(null);
	defineExpose({ focus: (): void => editor.value?.focus() });
</script>

<template>
	<div class="grid h-full min-h-0 grid-cols-2 border-t border-zinc-200 bg-white">
		<div class="flex min-h-0 flex-col border-r border-zinc-200">
			<div class="flex h-9 shrink-0 items-center border-b border-zinc-100 px-3 font-medium text-zinc-700">{{ t('diagram.console') }}</div>
			<div class="min-h-0 flex-1">
				<SqlEditor ref="editor" v-model="text" :engine="connection.engine" :schemas="completion" :placeholder="t('query.placeholder')" @run="run" />
			</div>
			<div class="flex h-10 shrink-0 items-center gap-2 border-t border-zinc-100 px-2">
				<button v-if="loading" type="button" class="run" :disabled="cancelling" @click="cancel"> <Square class="size-3 fill-current" /> {{ t(cancelling ? 'query.cancelling' : 'query.cancel') }} </button>
				<button v-else type="button" class="run" :disabled="!live" @click="run(text, 'cursor', text.length)">
					<Play class="size-3.5" /> {{ t('virtualView.run') }}
					<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd>
				</button>
				<span v-if="result && !error && !loading" class="flex items-center gap-1.5 text-xs text-zinc-500 tabular-nums">
					<Check class="size-3.5 text-emerald-600" />
					<template v-if="result.columns.length === 0 && result.affected !== undefined">{{ t('query.affected', { n: formatCount(result.affected) }, result.affected) }}</template>
					<template v-else>{{ t('data.rows', { n: formatCount(result.rows.length) }, result.rows.length) }}</template>
					· {{ result.durationMs }} ms
				</span>
			</div>
		</div>
		<div class="flex min-h-0 flex-col">
			<div class="flex h-9 shrink-0 items-center border-b border-zinc-100 pr-1.5 pl-3">
				<span class="font-medium text-zinc-700">{{ t('diagram.results') }}</span>
				<button type="button" class="ml-auto grid size-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900" :title="t('diagram.closeConsole')" @click="$emit('close')">
					<X class="size-4" />
				</button>
			</div>
			<ResultTabs v-if="outcomes.length > 1" v-model="activeIndex" :outcomes="outcomes" />
			<div class="min-h-0 flex-1 overflow-hidden">
				<p v-if="error" class="px-3 py-2 font-mono text-xs whitespace-pre-wrap text-danger" data-selectable>{{ error }}</p>
				<ResultGrid @selection-size="size => (selectionSize = size)" v-else-if="result" ref="grid" :result="result" :engine="connection.engine" @cell-menu="actions.cellMenu" />
				<p v-else class="px-3 py-3 text-zinc-400">{{ t('query.empty') }}</p>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.run {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
