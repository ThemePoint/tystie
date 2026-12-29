<script setup lang="ts">
	defineProps<{ title: string; subtitle?: string; badge?: string }>();
</script>

<template>
	<section class="flex flex-col rounded-xl border border-zinc-200 bg-white">
		<header class="flex items-start justify-between gap-3 px-4 pt-4">
			<div class="min-w-0">
				<h2 class="font-semibold">{{ title }}</h2>
				<p v-if="subtitle" class="mt-0.5 text-xs text-zinc-500">{{ subtitle }}</p>
			</div>
			<span v-if="badge" class="shrink-0 rounded-md border border-sky-100 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700">{{ badge }}</span>
			<slot name="actions" />
		</header>
		<div class="flex-1 p-4">
			<slot />
		</div>
	</section>
</template>
