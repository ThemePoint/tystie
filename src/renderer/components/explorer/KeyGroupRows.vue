<script setup lang="ts">
	import { KeyRound } from 'lucide-vue-next';
	import type { Component } from 'vue';
	import TreeRow from './TreeRow.vue';

	/** A Redis key group (`cache:*`) with the groups below it (`cache:product:*`). */
	export interface KeyGroupNode {
		/** The table: the group's MATCH pattern. */
		name: string;
		/** What the row shows: the pattern without its parent's prefix. */
		label: string;
		count?: number;
		/** Tooltip: the whole prefix, where the label is only its last part. */
		title?: string;
		children: KeyGroupNode[];
	}

	defineProps<{
		nodes: KeyGroupNode[];
		/** etcd and Consul: folders instead of key groups. */
		icon?: Component;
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
		:icon="icon ?? KeyRound"
		:title="node.title"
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
			:icon="icon"
			:muted="muted"
			:is-selected="isSelected"
			:is-expanded="isExpanded"
			@open="name => emit('open', name)"
			@toggle="name => emit('toggle', name)"
			@contextmenu="(event, name) => emit('contextmenu', event, name)"
		/>
	</TreeRow>
</template>
