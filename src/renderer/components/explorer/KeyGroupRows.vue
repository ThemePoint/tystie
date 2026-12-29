<script setup lang="ts">
	import { KeyRound } from 'lucide-vue-next';
	import TreeRow from './TreeRow.vue';

	/** A Redis key group (`cache:*`) with the groups below it (`cache:product:*`). */
	export interface KeyGroupNode {
		/** The table: the group's MATCH pattern. */
		name: string;
		/** What the row shows: the pattern without its parent's prefix. */
		label: string;
		count?: number;
		children: KeyGroupNode[];
	}

	defineProps<{
		nodes: KeyGroupNode[];
		muted: boolean;
		isSelected: (name: string) => boolean;
		isExpanded: (name: string) => boolean;
	}>();
	const emit = defineEmits<{ open: [name: string]; toggle: [name: string]; contextmenu: [event: MouseEvent, name: string] }>();
</script>

<template>
	<TreeRow
		v-for="node in nodes"
		:key="node.name"
		:label="node.label"
		:icon="KeyRound"
		:count="node.count"
		:muted="muted"
		:inset="!node.children.length"
		:expandable="node.children.length > 0"
		:expanded="isExpanded(node.name)"
		split
		:selected="isSelected(node.name)"
		@select="emit('open', node.name)"
		@toggle="emit('toggle', node.name)"
		@contextmenu="emit('contextmenu', $event, node.name)"
	>
		<KeyGroupRows
			:nodes="node.children"
			:muted="muted"
			:is-selected="isSelected"
			:is-expanded="isExpanded"
			@open="name => emit('open', name)"
			@toggle="name => emit('toggle', name)"
			@contextmenu="(event, name) => emit('contextmenu', event, name)"
		/>
	</TreeRow>
</template>
