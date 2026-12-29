<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileJson, KeyRound, ShieldCheck, TriangleAlert } from 'lucide-vue-next';
	import { EXPORT_PASSWORD_MIN, type Connection } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import ConnectionPickTree, { type PickGroup } from './ConnectionPickTree.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';

	/**
	 * Saves chosen connections as a tystie file: by category, with their categories and environments.
	 * Passwords only on request, then sealed with a file password; what ends up in the file is listed
	 * before saving.
	 */
	const props = defineProps<{ preselect?: string[] | null }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	// ---- which connections ----
	const chosen = ref<Set<string>>(new Set(props.preselect?.length ? props.preselect : explorer.connections.value.map(c => c.id)));
	/** By category, in the explorer's order; connections without one last. */
	const groups = computed(() => {
		const all = explorer.connections.value;
		const out = explorer.categories.value.map(c => ({ id: c.id, name: c.name, color: c.color as string | null, items: all.filter(x => x.categoryId === c.id) }));
		out.push({ id: '', name: t('connectionExport.uncategorized'), color: null, items: all.filter(x => !x.categoryId || !explorer.categories.value.some(c => c.id === x.categoryId)) });
		return out.filter(g => g.items.length);
	});
	const allIds = computed(() => explorer.connections.value.map(c => c.id));
	const state = (ids: string[]): 'all' | 'some' | 'none' => {
		const n = ids.filter(id => chosen.value.has(id)).length;
		return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
	};
	function setMany(ids: string[], on: boolean): void {
		const next = new Set(chosen.value);
		for (const id of ids) {
			if (on) next.add(id);
			else next.delete(id);
		}
		chosen.value = next;
	}
	/** As DataGrip shows it next to the name: user@host:port/database, or the file. */
	const where = (c: Connection): string => (c.filePath ? c.filePath : c.cloud ? t('connectionExport.viaCloud') : `${c.user ? `${c.user}@` : ''}${c.host ?? ''}${c.port ? `:${c.port}` : ''}${c.database ? `/${c.database}` : ''}`);
	const tree = computed<PickGroup[]>(() =>
		groups.value.map(g => ({ key: g.id || '-', name: g.name, color: g.color, items: g.items.map(c => ({ key: c.id, name: c.name, engine: c.engine, detail: where(c), readOnly: c.readOnly ? t('import.readOnly') : undefined })) })),
	);
	const picked = computed(() => explorer.connections.value.filter(c => chosen.value.has(c.id)));

	// ---- passwords ----
	const withPasswords = ref<boolean>(false);
	const password = ref<string>('');
	const repeat = ref<string>('');
	const passwordProblem = computed(() => {
		if (!withPasswords.value) return '';
		if (password.value.length < EXPORT_PASSWORD_MIN) return t('connectionExport.passwordShort', { n: EXPORT_PASSWORD_MIN });
		if (repeat.value && repeat.value !== password.value) return t('connectionExport.passwordMismatch');
		return '';
	});
	const passwordReady = computed(() => !withPasswords.value || (password.value.length >= EXPORT_PASSWORD_MIN && repeat.value === password.value));

	// ---- what goes into the file ----
	const usedCategories = computed(() => new Set(picked.value.flatMap(c => (c.categoryId && explorer.categories.value.some(k => k.id === c.categoryId) ? [c.categoryId] : []))).size);
	const usedEnvironments = computed(() => new Set(picked.value.flatMap(c => (c.environment ? [c.environment] : []))).size);

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function save(): Promise<void> {
		if (!picked.value.length || !passwordReady.value || busy.value) return;
		busy.value = true;
		error.value = '';
		try {
			const result = await window.api.imports.export({ ids: picked.value.map(c => c.id), password: withPasswords.value ? password.value : null });
			if (!result) return;
			showToast(t('connectionExport.done', { n: result.count, path: result.path }, result.count), 'success', 3500);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('connectionExport.title')" :close-label="t('connectionExport.cancel')" width="max-w-2xl" @close="emit('close')">
		<div class="flex flex-col gap-6">
			<!-- 1 · Connections -->
			<section>
				<h3 class="step">
					<span class="step-number">1</span>{{ t('connectionExport.stepPick') }}
					<label class="ml-auto flex cursor-default items-center gap-2 text-xs font-normal text-zinc-500">
						<UiCheckbox :model-value="state(allIds) === 'all'" :indeterminate="state(allIds) === 'some'" :label="t('connectionExport.all')" @update:model-value="setMany(allIds, state(allIds) !== 'all')" />
						{{ t('connectionExport.all') }}
					</label>
				</h3>
				<ConnectionPickTree v-if="tree.length" v-model:chosen="chosen" :groups="tree" class="max-h-72" />
				<p v-else class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">{{ t('connectionExport.none') }}</p>
			</section>

			<!-- 2 · Passwords -->
			<section>
				<h3 class="step"><span class="step-number">2</span>{{ t('connectionExport.stepPasswords') }}</h3>
				<div class="grid grid-cols-2 gap-2">
					<button type="button" class="choice" :aria-pressed="!withPasswords" @click="withPasswords = false">
						<span class="flex items-center gap-1.5 text-[13px] font-medium text-zinc-900"><ShieldCheck class="size-3.5 text-zinc-500" />{{ t('connectionExport.withoutPasswords') }}</span>
						<span class="text-xs text-zinc-500">{{ t('connectionExport.withoutPasswordsHint') }}</span>
					</button>
					<button type="button" class="choice" :aria-pressed="withPasswords" @click="withPasswords = true">
						<span class="flex items-center gap-1.5 text-[13px] font-medium text-zinc-900"><KeyRound class="size-3.5 text-zinc-500" />{{ t('connectionExport.withPasswords') }}</span>
						<span class="text-xs text-zinc-500">{{ t('connectionExport.withPasswordsHint') }}</span>
					</button>
				</div>
				<div v-if="withPasswords" class="mt-3 grid grid-cols-2 gap-2">
					<input v-model="password" type="password" class="field-input h-8 text-xs" :placeholder="t('connectionExport.password', { n: EXPORT_PASSWORD_MIN })" autocomplete="new-password" autofocus />
					<input v-model="repeat" type="password" class="field-input h-8 text-xs" :placeholder="t('connectionExport.repeat')" autocomplete="new-password" @keydown.enter="save" />
					<p v-if="passwordProblem && (password || repeat)" class="col-span-2 field-error mt-0">{{ passwordProblem }}</p>
					<p v-else class="col-span-2 text-[11px] text-zinc-400">{{ t('connectionExport.passwordHint') }}</p>
				</div>
			</section>

			<!-- What the file holds -->
			<section class="rounded-lg bg-zinc-50 px-4 py-3 text-xs text-zinc-600">
				<div class="mb-1.5 flex items-center gap-1.5 font-medium text-zinc-900"><FileJson class="size-3.5 text-zinc-500" />{{ t('connectionExport.contents') }}</div>
				<ul class="flex list-disc flex-col gap-0.5 pl-5">
					<li>{{ t('connectionExport.contentsConnections', { n: picked.length }, picked.length) }}</li>
					<li v-if="usedCategories || usedEnvironments">{{ t('connectionExport.contentsGroups', { categories: usedCategories, environments: usedEnvironments }) }}</li>
					<li>{{ t(withPasswords ? 'connectionExport.contentsSealed' : 'connectionExport.contentsNoPasswords') }}</li>
				</ul>
				<p class="mt-2 flex items-start gap-1.5 text-[11px] text-zinc-500"><TriangleAlert class="mt-px size-3 shrink-0" />{{ t('connectionExport.plainWarning') }}</p>
			</section>
			<p v-if="error" class="field-error">{{ error }}</p>
		</div>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('connectionExport.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="!picked.length || !passwordReady || busy" @click="save">{{ t('connectionExport.submit', { n: picked.length }, picked.length) }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.step {
		@apply mb-2.5 flex items-center gap-2 text-[13px] font-medium text-zinc-900;
	}
	.step-number {
		@apply grid size-5 place-items-center rounded-full bg-zinc-100 text-[11px] font-semibold text-zinc-600;
	}
	.choice {
		@apply flex flex-col items-start gap-0.5 rounded-lg border border-zinc-200 px-3 py-2.5 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50;
	}
	.choice[aria-pressed='true'] {
		@apply border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900;
	}
</style>
