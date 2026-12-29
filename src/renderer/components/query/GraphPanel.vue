<script lang="ts">
	import type { GraphNode, GraphRelationship } from '../../../shared/graph';

	/** What the graph view's side panel shows. */
	export type GraphSelection = { kind: 'node'; node: GraphNode } | { kind: 'relationship'; rel: GraphRelationship };
</script>

<script setup lang="ts">
	import { computed, ref, toRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Braces, Circle, ClipboardCopy, Spline, Waypoints, X } from 'lucide-vue-next';
	import { captionOf } from '../../../shared/graph';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { valueText, type LabelColors } from './graphLayout';

	/** A node's or relationship's id, labels or type and properties, beside the graph (not a popup). */
	const props = defineProps<{ selection: GraphSelection; area: HTMLElement | null; colors: LabelColors; nodeById: (id: string) => GraphNode | undefined; canExpand: boolean }>();
	const emit = defineEmits<{ select: [selection: GraphSelection]; expand: [node: GraphNode]; close: [] }>();
	const { t } = useI18n();

	const panel = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('graph', toRef(props, 'area'), 340);
	useEscapeClose(panel, () => emit('close'));

	const node = computed(() => (props.selection.kind === 'node' ? props.selection.node : null));
	const rel = computed(() => (props.selection.kind === 'relationship' ? props.selection.rel : null));
	const id = computed(() => node.value?.id ?? rel.value?.id ?? '');
	const properties = computed(() => Object.entries(node.value?.properties ?? rel.value?.properties ?? {}).sort(([a], [b]) => a.localeCompare(b)));
	const ends = computed(() =>
		rel.value
			? [
					{ key: 'from', id: rel.value.start, node: props.nodeById(rel.value.start) },
					{ key: 'to', id: rel.value.end, node: props.nodeById(rel.value.end) },
				]
			: [],
	);
	const json = (): string => JSON.stringify(node.value ? { id: node.value.id, labels: node.value.labels, properties: node.value.properties } : rel.value, null, 2);
</script>

<template>
	<aside ref="panel" class="relative flex h-full shrink-0 flex-col border-l border-zinc-200 bg-white" :style="{ width: `${panelSize.width.value}px` }" data-testid="graph-panel">
		<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
		<header class="flex h-10 shrink-0 items-center gap-1.5 border-b border-zinc-200 pr-1.5 pl-3">
			<Circle v-if="node" class="size-3.5 shrink-0" :style="{ color: colors.color(node.labels), fill: colors.color(node.labels) }" />
			<Spline v-else class="size-3.5 shrink-0 text-zinc-400" />
			<span class="min-w-0 truncate text-xs font-medium text-zinc-800">{{ node ? captionOf(node) : rel?.type }}</span>
			<span class="shrink-0 text-[11px] text-zinc-400">{{ t(node ? 'graph.panel.node' : 'graph.panel.relationship') }}</span>
			<span class="ml-auto" />
			<button v-if="node" type="button" class="tool" :title="t('graph.panel.expand')" :disabled="!canExpand" @click="emit('expand', node)"><Waypoints class="size-3.5" /></button>
			<button type="button" class="tool" :title="t('graph.panel.copyJson')" @click="copyToClipboard(json())"><Braces class="size-3.5" /></button>
			<button type="button" class="tool" :title="t('graph.panel.close')" @click="emit('close')"><X class="size-4" /></button>
		</header>
		<div class="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-selectable>
			<div class="field">
				<span class="name">{{ t('graph.panel.id') }}</span>
				<div class="value group font-mono text-xs">
					<span class="min-w-0 flex-1 break-all">{{ id }}</span>
					<button type="button" class="copy" :title="t('graph.panel.copyId')" @click="copyToClipboard(id)"><ClipboardCopy class="size-3.5" /></button>
				</div>
			</div>
			<div v-if="node" class="field">
				<span class="name">{{ t('graph.panel.labels') }}</span>
				<div class="flex flex-wrap gap-1">
					<span v-for="label in node.labels" :key="label" class="label-chip" :style="{ '--node': colors.color([label]) }">{{ label }}</span>
				</div>
			</div>
			<template v-if="rel">
				<div class="field">
					<span class="name">{{ t('graph.panel.type') }}</span>
					<div class="value font-mono text-xs">{{ rel.type }}</div>
				</div>
				<div v-for="end in ends" :key="end.key" class="field">
					<span class="name">{{ t(`graph.panel.${end.key}`) }}</span>
					<button v-if="end.node" type="button" class="value w-full text-left hover:bg-zinc-100" @click="emit('select', { kind: 'node', node: end.node })">
						<span class="mt-1 size-2 shrink-0 rounded-full" :style="{ background: colors.color(end.node.labels) }" />
						<span class="min-w-0 flex-1 truncate">{{ captionOf(end.node) }}</span>
						<span class="shrink-0 font-mono text-[11px] text-zinc-400">{{ end.node.labels.join(':') }}</span>
					</button>
					<div v-else class="value font-mono text-xs break-all">{{ end.id }}</div>
				</div>
			</template>
			<h3 class="mt-4 mb-1.5 text-xs font-medium text-zinc-500">{{ t('graph.panel.properties') }}</h3>
			<p v-if="!properties.length" class="text-xs text-zinc-400">{{ t('graph.panel.noProperties') }}</p>
			<div v-for="[key, value] in properties" :key="key" class="field">
				<span class="name">{{ key }}</span>
				<div class="value">
					<span v-if="value === null" class="font-mono text-[11px] text-zinc-300">null</span>
					<span v-else class="min-w-0 flex-1 break-words whitespace-pre-wrap" :class="typeof value === 'string' ? '' : 'font-mono text-xs'">{{ valueText(value) }}</span>
				</div>
			</div>
		</div>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.tool {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.field {
		@apply mb-2.5;
	}
	.name {
		@apply mb-0.5 block truncate text-xs font-medium text-zinc-700;
	}
	.value {
		@apply flex min-h-7 items-start gap-1.5 rounded-md bg-zinc-50 px-2.5 py-1.5 text-[13px] text-zinc-700;
	}
	.copy {
		@apply -my-0.5 grid size-5 shrink-0 place-items-center rounded text-zinc-300 opacity-0 group-hover:opacity-100 hover:bg-zinc-200/70 hover:text-zinc-700;
	}
	.label-chip {
		@apply inline-flex h-6 items-center rounded-md border px-2 text-xs text-zinc-800;
		border-color: var(--node);
		background: color-mix(in oklab, var(--node) 18%, var(--color-white));
	}
</style>
