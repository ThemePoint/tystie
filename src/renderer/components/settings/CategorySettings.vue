<script setup lang="ts">
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-vue-next';
	import ColorPicker from './ColorPicker.vue';
	import { CATEGORY_NAME_MAX, type Category, type CategoryColor } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';

	const { t } = useI18n();
	const { categories, connections, createCategory, updateCategory, removeCategory, reorderCategories } = useExplorer();

	const newName = ref<string>('');
	const newColor = ref<CategoryColor>('emerald');
	const confirmingDelete = ref<string | null>(null);

	const connectionCount = (id: string): number => connections.value.filter(c => c.categoryId === id).length;

	async function add(): Promise<void> {
		const name = newName.value.trim();
		if (!name) return;
		await createCategory({ name, color: newColor.value });
		newName.value = '';
	}

	/** Saves a rename on blur/Enter; an empty name snaps back to the old one. */
	async function rename(category: Category, event: Event): Promise<void> {
		const input = event.target as HTMLInputElement;
		const name = input.value.trim();
		if (!name || name === category.name) {
			input.value = category.name;
			return;
		}
		await updateCategory(category.id, { name });
	}

	async function move(index: number, delta: number): Promise<void> {
		const ids = categories.value.map(c => c.id);
		const [id] = ids.splice(index, 1);
		ids.splice(index + delta, 0, id);
		await reorderCategories(ids);
	}

	async function confirmDelete(id: string): Promise<void> {
		confirmingDelete.value = null;
		await removeCategory(id);
	}
</script>

<template>
	<div class="rounded-xl border border-zinc-200">
		<p v-if="categories.length === 0" class="px-4 py-6 text-center text-xs text-zinc-400">{{ t('settings.categories.empty') }}</p>

		<ul class="divide-y divide-zinc-100">
			<li v-for="(category, index) in categories" :key="category.id" class="px-4 py-2.5">
				<div v-if="confirmingDelete === category.id" class="flex items-center gap-3">
					<div class="min-w-0 flex-1">
						<div class="font-medium">{{ t('settings.categories.confirmDelete', { name: category.name }) }}</div>
						<div class="text-xs text-zinc-500">{{ t('settings.categories.deleteHint', connectionCount(category.id)) }}</div>
					</div>
					<button type="button" class="btn-secondary" @click="confirmingDelete = null">{{ t('settings.categories.cancel') }}</button>
					<button type="button" class="btn-danger" @click="confirmDelete(category.id)">{{ t('settings.categories.delete') }}</button>
				</div>

				<div v-else class="group flex items-center gap-3">
					<input
						:value="category.name"
						:maxlength="CATEGORY_NAME_MAX"
						:aria-label="t('settings.categories.rename')"
						class="h-8 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 font-medium outline-none hover:border-zinc-200 focus:border-zinc-400 focus:bg-white"
						@blur="rename(category, $event)"
						@keydown.enter="($event.target as HTMLInputElement).blur()"
					/>
					<span class="w-28 shrink-0 text-xs text-zinc-400">{{ t('settings.categories.connectionCount', connectionCount(category.id)) }}</span>
					<ColorPicker :model-value="category.color" @update:model-value="updateCategory(category.id, { color: $event })" />
					<div class="flex shrink-0 items-center">
						<button type="button" class="icon-btn" :disabled="index === 0" :title="t('settings.categories.moveUp')" @click="move(index, -1)"><ArrowUp class="size-3.5" /></button>
						<button type="button" class="icon-btn" :disabled="index === categories.length - 1" :title="t('settings.categories.moveDown')" @click="move(index, 1)"><ArrowDown class="size-3.5" /></button>
						<button type="button" class="icon-btn hover:text-rose-600" :title="t('settings.categories.delete')" @click="confirmingDelete = category.id"><Trash2 class="size-3.5" /></button>
					</div>
				</div>
			</li>
		</ul>

		<form class="flex items-center gap-3 border-t border-zinc-200 bg-zinc-50/60 px-4 py-2.5" @submit.prevent="add">
			<input
				v-model="newName"
				:maxlength="CATEGORY_NAME_MAX"
				:placeholder="t('settings.categories.namePlaceholder')"
				class="h-8 min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2 outline-none placeholder:text-zinc-400 focus:border-zinc-400"
			/>
			<ColorPicker v-model="newColor" />
			<button type="submit" class="btn-primary" :disabled="!newName.trim()"><Plus class="size-3.5" /> {{ t('settings.categories.add') }}</button>
		</form>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-btn {
		@apply grid size-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:pointer-events-none disabled:opacity-30;
	}
	.btn-primary {
		@apply inline-flex h-8 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 font-medium text-white hover:bg-zinc-800 disabled:opacity-40;
	}
	.btn-secondary {
		@apply inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-3 font-medium hover:bg-zinc-50;
	}
	.btn-danger {
		@apply inline-flex h-8 items-center rounded-lg bg-danger px-3 font-medium text-on-accent hover:bg-danger-hover;
	}
</style>
