<script setup lang="ts">
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Plus, Scan, ShieldCheck, Trash2 } from 'lucide-vue-next';
	import ColorPicker from './ColorPicker.vue';
	import { ENVIRONMENT_BADGE } from '../../categoryColors';
	import { CATEGORY_NAME_MAX, ENVIRONMENT_SHORT_MAX, type CategoryColor, type EnvironmentDef } from '../../../shared/ipc';
	import { environmentName, environmentShort, useEnvironments } from '../../composables/useEnvironments';
	import { useExplorer } from '../../composables/useExplorer';

	const { t } = useI18n();
	const { environments, createEnvironment, updateEnvironment, reorderEnvironments } = useEnvironments();
	const { connections, removeEnvironment } = useExplorer();

	/** The two switches of an environment, in this order. */
	const FLAGS = ['frame', 'confirm'] as const;

	const newName = ref<string>('');
	const newColor = ref<CategoryColor>('violet');
	const newFlags = ref<{ frame: boolean; confirm: boolean }>({ frame: false, confirm: false });
	const confirmingDelete = ref<string | null>(null);

	const connectionCount = (id: string): number => connections.value.filter(c => c.environment === id).length;

	async function add(): Promise<void> {
		const name = newName.value.trim();
		if (!name) return;
		await createEnvironment({ name, short: '', color: newColor.value, ...newFlags.value });
		newName.value = '';
	}

	/** Saves on blur/Enter. An empty name goes back to the default one (built-in) or the old one. */
	async function rename(environment: EnvironmentDef, event: Event): Promise<void> {
		const input = event.target as HTMLInputElement;
		const name = input.value.trim();
		if (name === environmentName(environment)) return;
		if (!name && !environment.name) return;
		await updateEnvironment(environment.id, { name });
		input.value = environmentName(environments.value.find(e => e.id === environment.id) ?? environment);
	}

	/** An empty short label means: derived from the name. */
	async function reshort(environment: EnvironmentDef, event: Event): Promise<void> {
		const input = event.target as HTMLInputElement;
		const short = input.value.trim();
		if (short === environmentShort(environment) || short === environment.short) return;
		await updateEnvironment(environment.id, { short });
		input.value = environmentShort(environments.value.find(e => e.id === environment.id) ?? environment);
	}

	async function move(index: number, delta: number): Promise<void> {
		const ids = environments.value.map(e => e.id);
		const [id] = ids.splice(index, 1);
		ids.splice(index + delta, 0, id);
		await reorderEnvironments(ids);
	}

	async function confirmDelete(id: string): Promise<void> {
		confirmingDelete.value = null;
		await removeEnvironment(id);
	}
</script>

<template>
	<div class="flex flex-col gap-4">
		<div class="@container rounded-xl border border-zinc-200">
			<p v-if="environments.length === 0" class="px-4 py-6 text-center text-xs text-zinc-400">{{ t('settings.environments.empty') }}</p>

			<ul class="divide-y divide-zinc-100">
				<li v-for="(environment, index) in environments" :key="environment.id" class="px-4 py-2.5">
					<div v-if="confirmingDelete === environment.id" class="flex items-center gap-3">
						<div class="min-w-0 flex-1">
							<div class="font-medium">{{ t('settings.environments.confirmDelete', { name: environmentName(environment) }) }}</div>
							<div class="text-xs text-zinc-500">{{ t('settings.environments.deleteHint', connectionCount(environment.id)) }}</div>
						</div>
						<button type="button" class="btn-secondary" @click="confirmingDelete = null">{{ t('settings.environments.cancel') }}</button>
						<button type="button" class="btn-danger" @click="confirmDelete(environment.id)">{{ t('settings.environments.delete') }}</button>
					</div>

					<div v-else class="flex items-center gap-3">
						<input
							:value="environmentShort(environment)"
							:maxlength="ENVIRONMENT_SHORT_MAX"
							:aria-label="t('settings.environments.short')"
							:title="t('settings.environments.shortHint')"
							:class="ENVIRONMENT_BADGE[environment.color]"
							class="h-6 w-16 shrink-0 rounded-md border border-transparent px-1.5 text-center text-[11px] font-medium outline-none hover:border-zinc-300 focus:border-zinc-400"
							@blur="reshort(environment, $event)"
							@keydown.enter="($event.target as HTMLInputElement).blur()"
						/>
						<input
							:value="environmentName(environment)"
							:maxlength="CATEGORY_NAME_MAX"
							:aria-label="t('settings.environments.rename')"
							class="h-8 min-w-32 flex-1 rounded-md border border-transparent bg-transparent px-2 font-medium outline-none hover:border-zinc-200 focus:border-zinc-400 focus:bg-white"
							@blur="rename(environment, $event)"
							@keydown.enter="($event.target as HTMLInputElement).blur()"
						/>
						<!-- Only where the row has room; it fits next to the controls from about 48rem. -->
						<span class="hidden w-28 shrink-0 truncate text-xs whitespace-nowrap text-zinc-400 @3xl:block">{{ t('settings.environments.connectionCount', connectionCount(environment.id)) }}</span>
						<div class="flex shrink-0 gap-1">
							<button
								v-for="flag in FLAGS"
								:key="flag"
								type="button"
								class="flag"
								:class="{ on: environment[flag] }"
								:aria-pressed="environment[flag]"
								:title="t(`settings.environments.flagHints.${flag}`)"
								@click="updateEnvironment(environment.id, { [flag]: !environment[flag] })"
							>
								<component :is="flag === 'frame' ? Scan : ShieldCheck" class="size-3" />{{ t(`settings.environments.flags.${flag}`) }}
							</button>
						</div>
						<ColorPicker :model-value="environment.color" @update:model-value="updateEnvironment(environment.id, { color: $event })" />
						<div class="flex shrink-0 items-center">
							<button type="button" class="icon-btn" :disabled="index === 0" :title="t('settings.environments.moveUp')" @click="move(index, -1)"><ArrowUp class="size-3.5" /></button>
							<button type="button" class="icon-btn" :disabled="index === environments.length - 1" :title="t('settings.environments.moveDown')" @click="move(index, 1)"><ArrowDown class="size-3.5" /></button>
							<button type="button" class="icon-btn hover:text-rose-600" :title="t('settings.environments.delete')" @click="confirmingDelete = environment.id"><Trash2 class="size-3.5" /></button>
						</div>
					</div>
				</li>
			</ul>

			<form class="flex items-center gap-3 border-t border-zinc-200 bg-zinc-50/60 px-4 py-2.5" @submit.prevent="add">
				<input
					v-model="newName"
					:maxlength="CATEGORY_NAME_MAX"
					:placeholder="t('settings.environments.namePlaceholder')"
					class="h-8 min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2 outline-none placeholder:text-zinc-400 focus:border-zinc-400"
				/>
				<div class="flex shrink-0 gap-1">
					<button v-for="flag in FLAGS" :key="flag" type="button" class="flag" :class="{ on: newFlags[flag] }" :aria-pressed="newFlags[flag]" :title="t(`settings.environments.flagHints.${flag}`)" @click="newFlags[flag] = !newFlags[flag]">
						<component :is="flag === 'frame' ? Scan : ShieldCheck" class="size-3" />{{ t(`settings.environments.flags.${flag}`) }}
					</button>
				</div>
				<ColorPicker v-model="newColor" />
				<button type="submit" class="btn-primary" :disabled="!newName.trim()"><Plus class="size-3.5" /> {{ t('settings.environments.add') }}</button>
			</form>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.flag {
		@apply inline-flex h-6 items-center gap-1 rounded-md border border-zinc-200 px-1.5 text-[11px] text-zinc-400 hover:border-zinc-300 hover:text-zinc-600;
	}
	.flag.on {
		@apply border-zinc-300 bg-zinc-100 font-medium text-zinc-800;
	}
	.icon-btn {
		@apply grid size-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:pointer-events-none disabled:opacity-30;
	}
	.btn-primary {
		@apply inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-zinc-900 px-3 font-medium whitespace-nowrap text-white hover:bg-zinc-800 disabled:opacity-40;
	}
	.btn-secondary {
		@apply inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-white px-3 font-medium hover:bg-zinc-50;
	}
	.btn-danger {
		@apply inline-flex h-8 items-center rounded-lg bg-danger px-3 font-medium text-on-accent hover:bg-danger-hover;
	}
</style>
