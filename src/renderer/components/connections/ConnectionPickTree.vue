<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { ChevronDown, ChevronRight, CopyCheck, Folder, FolderOpen, KeyRound, Lock, ShieldAlert, type LucideIcon } from 'lucide-vue-next';
	import type { PlatformId } from '../../../shared/platforms';
	import { CATEGORY_BG } from '../../categoryColors';
	import EngineBadge from '../ui/EngineBadge.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';

	export interface PickRow {
		key: string;
		name: string;
		engine: PlatformId;
		/** user@host:port/database, a file, …: shown muted beside the name. */
		detail: string;
		/** Each flag is shown as an icon with this text on hover. */
		duplicate?: string;
		protected?: string;
		readOnly?: string;
		password?: string;
	}
	/** One folder of the tree. Without a name, its rows sit at the top level. */
	export interface PickGroup {
		key: string;
		name: string;
		color?: string | null;
		items: PickRow[];
	}

	/**
	 * The connections to import or export, as a tree like the data sources in DataGrip: one line per
	 * node, folders that open and close with a checkbox for all of their connections, the details
	 * beside the name.
	 */
	const props = defineProps<{ groups: PickGroup[] }>();

	// The flags as icons in fixed columns at the end of the row, so they line up from row to row.
	// Only columns some row needs are there.
	type Flag = 'duplicate' | 'protected' | 'readOnly' | 'password';
	const FLAGS: { id: Flag; icon: LucideIcon; tone: string }[] = [
		{ id: 'duplicate', icon: CopyCheck, tone: 'text-zinc-400' },
		{ id: 'protected', icon: ShieldAlert, tone: 'text-rose-500' },
		{ id: 'readOnly', icon: Lock, tone: 'text-zinc-400' },
		{ id: 'password', icon: KeyRound, tone: 'text-zinc-400' },
	];
	const columns = computed(() => FLAGS.filter(f => props.groups.some(g => g.items.some(r => r[f.id]))));
	const chosen = defineModel<Set<string>>('chosen', { required: true });

	const collapsed = ref<Set<string>>(new Set());
	function toggleFolder(key: string): void {
		const next = new Set(collapsed.value);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		collapsed.value = next;
	}
	const chosenIn = (items: PickRow[]): number => items.filter(r => chosen.value.has(r.key)).length;
	function setMany(items: PickRow[], on: boolean): void {
		const next = new Set(chosen.value);
		for (const r of items) {
			if (on) next.add(r.key);
			else next.delete(r.key);
		}
		chosen.value = next;
	}
</script>

<template>
	<div class="overflow-auto rounded-lg border border-zinc-200 p-1">
		<template v-for="group in groups" :key="group.key">
			<div v-if="group.name" class="tree-row font-medium text-zinc-900">
				<button type="button" tabindex="-1" class="grid size-5 shrink-0 place-items-center rounded text-zinc-400 hover:text-zinc-700" :aria-expanded="!collapsed.has(group.key)" @click="toggleFolder(group.key)">
					<component :is="collapsed.has(group.key) ? ChevronRight : ChevronDown" class="size-3.5" />
				</button>
				<UiCheckbox
					:model-value="chosenIn(group.items) === group.items.length"
					:indeterminate="chosenIn(group.items) > 0 && chosenIn(group.items) < group.items.length"
					:label="group.name"
					@update:model-value="setMany(group.items, chosenIn(group.items) !== group.items.length)"
				/>
				<span v-if="group.color" class="mx-1 size-2 shrink-0 rounded-full" :class="CATEGORY_BG[group.color as keyof typeof CATEGORY_BG]" />
				<component :is="collapsed.has(group.key) ? Folder : FolderOpen" v-else class="size-4 shrink-0 text-zinc-400" />
				<button type="button" tabindex="-1" class="min-w-0 truncate text-left" @click="toggleFolder(group.key)">{{ group.name }}</button>
				<span class="text-xs font-normal text-zinc-400 tabular-nums">{{ group.items.length }}</span>
			</div>
			<div v-if="!collapsed.has(group.key)" :class="group.name ? 'ml-3.5 border-l border-zinc-200 pl-2' : ''">
				<label v-for="row in group.items" :key="row.key" class="tree-row cursor-default" :class="group.name ? 'pl-1' : 'pl-7'">
					<UiCheckbox :model-value="chosen.has(row.key)" :label="row.name" @update:model-value="setMany([row], !chosen.has(row.key))" />
					<EngineBadge :engine="row.engine" />
					<span class="max-w-[45%] shrink-0 truncate" :class="row.duplicate ? 'text-zinc-400' : 'text-zinc-900'">{{ row.name }}</span>
					<span class="min-w-0 flex-1 truncate font-mono text-xs" :class="row.duplicate ? 'text-zinc-300' : 'text-zinc-400'" :title="row.detail">{{ row.detail }}</span>
					<span v-for="flag in columns" :key="flag.id" class="grid size-4 shrink-0 place-items-center" :title="row[flag.id]">
						<component :is="flag.icon" v-if="row[flag.id]" class="size-3.5" :class="flag.tone" :aria-label="row[flag.id]" />
					</span>
				</label>
			</div>
		</template>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tree-row {
		@apply flex h-8 items-center gap-2 rounded-md pr-2 pl-1 text-[13px] transition-colors hover:bg-zinc-100/70;
	}
</style>
