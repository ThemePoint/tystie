<script setup lang="ts">
	import type { Inline } from './markdown';

	/** Inline Markdown (see markdown.ts); renders itself for nested emphasis. */
	defineProps<{ nodes: Inline[] }>();
</script>

<template>
	<template v-for="(node, i) in nodes" :key="i">
		<template v-if="node.type === 'text'">{{ node.text }}</template>
		<code v-else-if="node.type === 'code'" class="rounded bg-zinc-100 px-1 py-px font-mono text-[12px] text-zinc-800">{{ node.text }}</code>
		<strong v-else-if="node.type === 'strong'" class="font-semibold"><MdInline :nodes="node.children" /></strong>
		<em v-else-if="node.type === 'em'"><MdInline :nodes="node.children" /></em>
		<del v-else-if="node.type === 'del'"><MdInline :nodes="node.children" /></del>
		<!-- Opens in the system browser (the window's open handler); the app itself never navigates. -->
		<a v-else-if="node.type === 'link'" :href="node.href" target="_blank" rel="noopener noreferrer" class="text-zinc-900 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600"><MdInline :nodes="node.children" /></a>
	</template>
</template>
