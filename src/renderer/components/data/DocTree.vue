<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight } from 'lucide-vue-next';
	import type { DocNode } from '../../../shared/documents';

	/**
	 * One field of a document and, for objects and arrays, its children: typed values (strings quoted,
	 * numbers, ObjectId, dates …), containers folded beyond the first levels. `expand` is a signal from the
	 * card: a number that changes to fold (negative) or unfold (positive) everything.
	 */
	const props = defineProps<{ node: DocNode; name?: string; depth: number; expand: number }>();
	const { t, locale } = useI18n();

	const container = computed(() => props.node.kind !== 'value');
	const size = computed(() => (props.node.kind === 'object' ? props.node.entries.length : props.node.kind === 'array' ? props.node.items.length : 0));
	// Open: the document's own fields, and small objects one level further.
	const open = ref<boolean>(props.depth === 0 || (props.depth === 1 && size.value <= 8));
	watch(
		() => props.expand,
		value => {
			if (value !== 0) open.value = value > 0;
		},
	);

	const children = computed<[string, DocNode][]>(() => (props.node.kind === 'object' ? props.node.entries : props.node.kind === 'array' ? props.node.items.map((n, i) => [String(i), n]) : []));
	const summary = computed(() => (props.node.kind === 'array' ? t('documents.items', { n: size.value }, size.value) : t('documents.fields', { n: size.value }, size.value)));

	/** How a scalar reads: strings quoted, dates in local time (the stored value as tooltip). */
	const value = computed(() => {
		if (props.node.kind !== 'value') return { text: '', tone: '', title: '' };
		const { type, text } = props.node;
		switch (type) {
			case 'string':
				return { text: JSON.stringify(text), tone: 'text-emerald-700', title: '' };
			case 'int':
			case 'long':
			case 'double':
			case 'decimal':
				return { text, tone: 'text-sky-700', title: type };
			case 'bool':
				return { text, tone: 'text-violet-700', title: '' };
			case 'null':
				return { text: 'null', tone: 'text-zinc-400', title: '' };
			case 'objectId':
				return { text: `ObjectId('${text}')`, tone: 'text-amber-700', title: '' };
			case 'date': {
				const d = new Date(text);
				return { text: Number.isNaN(d.getTime()) ? text : d.toLocaleString(locale.value, { dateStyle: 'medium', timeStyle: 'medium' }), tone: 'text-rose-700', title: text };
			}
			default:
				return { text, tone: 'text-zinc-700', title: type };
		}
	});
	/** Types worth naming next to the value (everything but the obvious ones). */
	const typeTag = computed(() => (props.node.kind === 'value' && !['string', 'int', 'double', 'bool', 'null', 'objectId'].includes(props.node.type) ? props.node.type : ''));
</script>

<template>
	<div class="font-mono text-xs leading-6">
		<div v-if="name !== undefined" class="flex min-w-0 items-start gap-1" :style="{ paddingLeft: `${(depth - 1) * 16}px` }">
			<button v-if="container && size" type="button" class="mt-1 grid size-4 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :aria-expanded="open" @click="open = !open">
				<ChevronRight class="size-3 transition-transform duration-100" :class="{ 'rotate-90': open }" />
			</button>
			<span v-else class="w-4 shrink-0" />
			<span class="shrink-0 text-zinc-500">{{ name }}:</span>
			<template v-if="container">
				<button v-if="size" type="button" class="truncate text-zinc-400 hover:text-zinc-700" @click="open = !open">
					{{ node.kind === 'array' ? '[' : '{' }}<template v-if="!open"> {{ summary }} {{ node.kind === 'array' ? ']' : '}' }}</template>
				</button>
				<span v-else class="text-zinc-400">{{ node.kind === 'array' ? '[]' : '{}' }}</span>
			</template>
			<span v-else class="min-w-0 break-all whitespace-pre-wrap" :class="value.tone" :title="value.title" data-selectable>{{ value.text }}</span>
			<span v-if="typeTag" class="mt-1 shrink-0 rounded bg-zinc-100 px-1 text-[10px] leading-4 text-zinc-500">{{ typeTag }}</span>
		</div>
		<template v-if="container && (open || name === undefined)">
			<DocTree v-for="[key, child] in children" :key="key" :node="child" :name="key" :depth="depth + 1" :expand="expand" />
			<div v-if="name !== undefined && size" class="text-zinc-400" :style="{ paddingLeft: `${(depth - 1) * 16 + 20}px` }">{{ node.kind === 'array' ? ']' : '}' }}</div>
		</template>
	</div>
</template>
