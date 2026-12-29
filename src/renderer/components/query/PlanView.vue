<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { selfWeight, type PlanNode } from './plan';
	import { formatCount } from '../../format';

	const props = defineProps<{ plan: PlanNode }>();
	const { t } = useI18n();

	interface Line {
		node: PlanNode;
		depth: number;
		weight: number;
		last: boolean[];
	}
	/** The tree as lines, depth first; `last` says per level whether a branch ends there (for the guides). */
	const lines = computed<Line[]>(() => {
		const out: Line[] = [];
		const walk = (node: PlanNode, depth: number, last: boolean[]): void => {
			out.push({ node, depth, weight: selfWeight(node), last });
			node.children.forEach((child, i) => walk(child, depth + 1, [...last, i === node.children.length - 1]));
		};
		walk(props.plan, 0, []);
		return out;
	});
	const heaviest = computed(() => Math.max(0, ...lines.value.map(l => l.weight)));
	const measured = computed(() => props.plan.time !== undefined);
	const share = (line: Line): number => (heaviest.value > 0 ? line.weight / heaviest.value : 0);
	const figure = (n: number | undefined, digits: number = 0): string => (n === undefined ? '' : formatCount(Number(n.toFixed(digits))));
</script>

<template>
	<div class="h-full overflow-auto" data-selectable>
		<div class="flex h-8 items-center gap-4 border-b border-zinc-200 px-4 text-xs text-zinc-400">
			<span class="flex-1">{{ t('plan.step') }}</span>
			<span class="w-24 text-right">{{ t('plan.rows') }}</span>
			<span class="w-24 text-right">{{ measured ? t('plan.time') : t('plan.cost') }}</span>
			<span class="w-32">{{ t('plan.share') }}</span>
		</div>
		<div v-for="(line, i) in lines" :key="i" class="flex min-h-9 items-center gap-4 border-b border-zinc-900/[0.06] px-4 py-1.5" :class="line.weight === heaviest && heaviest > 0 ? 'bg-amber-50/60' : ''">
			<div class="flex min-w-0 flex-1 items-start">
				<span v-for="(end, level) in line.last.slice(0, -1)" :key="level" class="w-5 shrink-0 self-stretch" :class="end ? '' : 'border-l border-zinc-200'" style="margin-left: 7px; width: 13px" />
				<span v-if="line.depth > 0" class="mr-1.5 mt-2.5 h-px w-3 shrink-0 bg-zinc-300" />
				<div class="min-w-0">
					<p class="text-[13px] font-medium text-zinc-800">
						{{ line.node.label }}
						<span v-if="line.weight === heaviest && heaviest > 0" class="ml-1.5 text-xs font-normal text-amber-700">{{ t('plan.heaviest') }}</span>
					</p>
					<p v-if="line.node.detail" class="font-mono text-[11px] break-all text-zinc-500">{{ line.node.detail }}</p>
				</div>
			</div>
			<span class="w-24 shrink-0 text-right font-mono text-xs text-zinc-600 tabular-nums">{{ figure(line.node.rows) }}</span>
			<span class="w-24 shrink-0 text-right font-mono text-xs text-zinc-600 tabular-nums">{{ measured ? `${figure(line.node.time, 2)} ms` : figure(line.node.cost, 1) }}</span>
			<span class="h-1.5 w-32 shrink-0 overflow-hidden rounded-full bg-zinc-100">
				<span class="block h-full rounded-full" :class="line.weight === heaviest && heaviest > 0 ? 'bg-amber-500' : 'bg-zinc-300'" :style="{ width: `${Math.max(share(line) * 100, line.weight > 0 ? 2 : 0)}%` }" />
			</span>
		</div>
	</div>
</template>
