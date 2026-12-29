<script setup lang="ts">
	import { computed, onMounted, provide, ref, watch, type Component } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, ChevronRight, Cloud, Database, FileJson, FileUp, Link, Loader2, LockOpen, Search, Server, SquareCode } from 'lucide-vue-next';
	import type { ImportTarget } from '../../../shared/ipc';
	import type { ImportCandidate, ImportSource } from '../../../shared/importers';
	import { getPlatform } from '../../../shared/platforms';
	import { isProtected, loadEnvironments } from '../../composables/useEnvironments';
	import { useExplorer } from '../../composables/useExplorer';
	import { useView } from '../../composables/useView';
	import { LEAVE_FOR_SETTINGS } from '../../composables/useCliTools';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import CloudImportStep from './CloudImportStep.vue';
	import ConnectionPickTree, { type PickGroup, type PickRow } from './ConnectionPickTree.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * A guided import: first what to import from (JetBrains IDEs, DBeaver, pgAdmin, a tystie file,
	 * URLs), then where exactly (what was found on this machine, a file, pasted text), then which
	 * connections. What will happen (how many, which category, passwords or not) is spelled out before
	 * the button is pressed. A dropped or pasted source starts at the last step.
	 */
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	// The link to Settings → Tools (a missing cloud CLI) closes the dialog: nothing chosen there is lost.
	provide(LEAVE_FOR_SETTINGS, async () => {
		dialog.value?.close();
		return true;
	});

	type Kind = 'jetbrains' | 'dbeaver' | 'pgadmin' | 'cloud' | 'tystie' | 'urls';
	const KINDS: { id: Kind; icon: Component; tool?: ImportSource['tool'] }[] = [
		{ id: 'jetbrains', icon: SquareCode, tool: 'datagrip' },
		{ id: 'dbeaver', icon: Database, tool: 'dbeaver' },
		{ id: 'pgadmin', icon: Server },
		{ id: 'cloud', icon: Cloud },
		{ id: 'tystie', icon: FileJson },
		{ id: 'urls', icon: Link },
	];
	const step = ref<1 | 2 | 3>(1);
	const kind = ref<Kind | null>(null);

	// ---- found on this machine ----
	const detected = ref<ImportSource[]>([]);
	const detecting = ref<boolean>(true);
	const foundFor = (k: Kind): ImportSource[] => detected.value.filter(s => KINDS.find(x => x.id === k)?.tool === s.tool);
	const foundCount = (k: Kind): number => foundFor(k).reduce((n, s) => n + s.candidates.length, 0);

	const source = ref<ImportSource | null>(null);
	const pasted = ref<string>('');
	const error = ref<string>('');

	function pickKind(next: Kind): void {
		kind.value = next;
		error.value = '';
		step.value = 2;
		if (next === 'urls') {
			void navigator.clipboard
				.readText()
				.then(text => {
					if (text.trim() && !pasted.value.trim()) pasted.value = text;
				})
				.catch(() => undefined);
		}
	}
	function back(): void {
		error.value = '';
		if (step.value === 3 && kind.value) step.value = 2;
		else {
			step.value = 1;
			kind.value = null;
		}
	}

	function choose(next: ImportSource): void {
		source.value = next;
		error.value = '';
		step.value = 3;
		// Everything new is ticked; what exists already is not.
		chosen.value = new Set(next.candidates.filter(c => !isDuplicate(c)).map(c => c.key));
		// Folders in the source (project, group, category): kept by default.
		target.value = next.candidates.some(c => c.folder) ? 'source' : defaultCategory;
		secretPassword.value = '';
		unlocked.value = false;
		unlockError.value = '';
	}
	async function pickFile(): Promise<void> {
		error.value = '';
		try {
			const result = await window.api.imports.file();
			if (result) choose(result);
		} catch (err) {
			error.value = cleanError(err);
		}
	}
	async function readPasted(): Promise<void> {
		error.value = '';
		const result = await window.api.imports.text(pasted.value);
		if (result) choose({ ...result, label: t('import.pasted') });
		else error.value = t('import.nothingFound');
	}
	/** Shown in the source's title: the IDE's projects, or the source's own label. */
	const sourceLabel = (s: ImportSource): string => (s.projects ? t('import.projects', { ide: s.projects.ide }) : s.label);

	// ---- step 2: the connections ----
	const chosen = ref<Set<string>>(new Set());
	/** Same engine, host, port, database and user (or file) as a connection that exists already. */
	const signature = (c: Pick<ImportCandidate, 'engine' | 'host' | 'port' | 'database' | 'user' | 'filePath' | 'cloud'>): string => {
		const platform = getPlatform(c.engine);
		// Through a cloud connector: the instance (Cloud SQL) or the endpoint stands for the host.
		const cloud = (c.cloud ?? {}) as { instanceConnectionName?: string; host?: string; port?: number };
		const port = c.port ?? cloud.port ?? ('defaultPort' in platform ? (platform.defaultPort as number) : '');
		return [c.engine, c.filePath ?? '', (c.host ?? cloud.instanceConnectionName ?? cloud.host ?? '').toLowerCase(), port, c.database, c.user].join('|');
	};
	const existing = computed(() => new Set(explorer.connections.value.map(c => signature(c))));
	const isDuplicate = (c: ImportCandidate): boolean => existing.value.has(signature(c));
	const candidates = computed(() => source.value?.candidates ?? []);
	const allChosen = computed(() => !!candidates.value.length && candidates.value.every(c => chosen.value.has(c.key)));
	const toggleAll = (): void => void (chosen.value = allChosen.value ? new Set() : new Set(candidates.value.map(c => c.key)));
	/** As DataGrip shows it next to the name: user@host:port/database, or the file. */
	const where = (c: ImportCandidate): string => {
		if (c.filePath) return c.filePath;
		const cloud = (c.cloud ?? {}) as { instanceConnectionName?: string; host?: string; port?: number };
		if (cloud.instanceConnectionName) return `${cloud.instanceConnectionName}${c.database ? `/${c.database}` : ''}`;
		const host = c.host ?? cloud.host ?? '';
		const port = c.port ?? cloud.port;
		return `${c.user ? `${c.user}@` : ''}${host}${port ? `:${port}` : ''}${c.database ? `/${c.database}` : ''}`;
	};

	// The list as a tree: one folder per folder of the source (in the order they first appear), then
	// the connections without a folder.
	const tree = computed<PickGroup[]>(() => {
		const byFolder = new Map<string, PickRow[]>();
		for (const c of candidates.value) {
			const folder = c.folder?.trim() ?? '';
			const row: PickRow = {
				key: c.key,
				name: c.name,
				engine: c.engine,
				detail: c.buckets ? `${where(c)} · ${t('import.cloud.buckets', { n: c.buckets }, c.buckets)}` : where(c),
				duplicate: isDuplicate(c) ? `${t('import.duplicate')}. ${t('import.duplicateHint')}` : undefined,
				protected: isProtected(c) ? t('import.protected') : undefined,
				readOnly: c.readOnly ? t('import.readOnly') : undefined,
				password: c.password || c.secretRef ? t(c.password ? 'import.withPassword' : 'import.withSealed') : undefined,
			};
			byFolder.set(folder, [...(byFolder.get(folder) ?? []), row]);
		}
		const loose = byFolder.get('') ?? [];
		byFolder.delete('');
		return [...[...byFolder].map(([name, items]) => ({ key: name, name, items })), ...(loose.length ? [{ key: '', name: '', items: loose }] : [])];
	});
	const picked = computed(() => candidates.value.filter(c => chosen.value.has(c.key)));

	// ---- where they go ----
	const active = explorer.activeCategory.value;
	const defaultCategory = active !== 'all' && active !== 'favorites' ? String(active) : '';
	/** A category id, '' for none, or 'source' (as in the source; missing ones are created). */
	const target = ref<string>(defaultCategory);
	const hasFolders = computed(() => candidates.value.some(c => c.folder));
	const targetOptions = computed(() => [...(hasFolders.value ? [{ value: 'source', label: t('import.targetSource') }] : []), { value: '', label: t('import.noCategory') }, ...explorer.categories.value.map(c => ({ value: c.id, label: c.name }))]);
	/** Categories "as in the source" that do not exist yet. */
	const newCategories = computed(() => {
		if (target.value !== 'source') return [];
		const known = new Set(explorer.categories.value.map(c => c.name.toLowerCase()));
		return [...new Set(picked.value.flatMap(c => (c.folder?.trim() ? [c.folder.trim()] : [])))].filter(name => !known.has(name.toLowerCase()));
	});

	// ---- passwords ----
	const sealedCount = computed(() => (source.value?.secrets ? candidates.value.filter(c => c.secretRef).length : 0));
	const secretPassword = ref<string>('');
	const unlocked = ref<boolean>(false);
	const unlocking = ref<boolean>(false);
	const unlockError = ref<string>('');
	async function unlock(): Promise<void> {
		if (!source.value?.secrets || !secretPassword.value || unlocking.value) return;
		unlocking.value = true;
		unlockError.value = '';
		try {
			unlocked.value = await window.api.imports.unlock(JSON.parse(JSON.stringify(source.value.secrets)), secretPassword.value);
			if (!unlocked.value) unlockError.value = t('import.secrets.wrong');
		} finally {
			unlocking.value = false;
		}
	}
	/** Chosen connections that come with a password (from a URL, or from the unlocked file). */
	const withPassword = computed(() => picked.value.filter(c => c.password || (unlocked.value && c.secretRef)).length);

	// ---- import ----
	const busy = ref<boolean>(false);
	async function submit(): Promise<void> {
		if (!source.value || !picked.value.length || busy.value) return;
		busy.value = true;
		error.value = '';
		try {
			// A deep, plain copy: nested objects (params, cloud, proxy) are reactive proxies, which IPC cannot clone.
			const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
			const importTarget: ImportTarget = target.value === 'source' ? { kind: 'source' } : target.value ? { kind: 'category', id: target.value } : { kind: 'none' };
			const result = await window.api.imports.create(plain(picked.value), {
				target: importTarget,
				secrets: unlocked.value && source.value.secrets ? { sealed: plain(source.value.secrets), password: secretPassword.value } : null,
				environments: plain(source.value.environments ?? []),
			});
			explorer.connections.value = result.connections;
			if (result.createdCategories) explorer.categories.value = await window.api.categories.list();
			if (result.createdEnvironments) await loadEnvironments();
			if (result.skipped) {
				error.value = t('import.skippedInvalid', { n: result.skipped }, result.skipped);
				return;
			}
			showToast(t('import.done', { n: result.created }, result.created));
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}

	// A file dropped onto the window (also while the dialog is open) becomes the source.
	const { importPreset } = useView();
	watch(importPreset, preset => {
		if (!preset) return;
		kind.value = null;
		choose(preset);
	});
	onMounted(async () => {
		if (importPreset.value) choose(importPreset.value);
		try {
			detected.value = await window.api.imports.detect();
		} finally {
			detecting.value = false;
		}
	});
</script>

<template>
	<UiDialog ref="dialog" :title="t('import.title')" :close-label="t('import.cancel')" width="max-w-3xl" @close="emit('close')">
		<div class="flex flex-col gap-6">
			<!-- Steps -->
			<nav class="-mt-1 flex items-center gap-2 text-xs text-zinc-400" :aria-label="t('import.steps')">
				<button v-if="step > 1" type="button" class="mr-1 grid size-6 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :title="t('import.back')" @click="back"><ArrowLeft class="size-3.5" /></button>
				<template v-for="n in 3" :key="n">
					<ChevronRight v-if="n > 1" class="size-3 text-zinc-300" />
					<span class="flex items-center gap-1.5" :class="n === step ? 'font-medium text-zinc-900' : n < step ? 'text-zinc-600' : ''">
						<span class="step-number" :class="n === step ? 'bg-zinc-900! text-white!' : ''">{{ n }}</span>{{ t(`import.stepNames.${n}`) }}
					</span>
				</template>
			</nav>

			<!-- 1 · What to import from -->
			<section v-if="step === 1" class="flex flex-col gap-2">
				<button v-for="k in KINDS" :key="k.id" type="button" class="kind" @click="pickKind(k.id)">
					<span class="grid size-9 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-600"><component :is="k.icon" class="size-4.5" /></span>
					<span class="min-w-0 flex-1">
						<span class="block text-[13px] font-medium text-zinc-900">{{ t(`import.kinds.${k.id}.title`) }}</span>
						<span class="block text-xs text-zinc-500">{{ t(`import.kinds.${k.id}.hint`) }}</span>
					</span>
					<Loader2 v-if="k.tool && detecting" class="size-3.5 shrink-0 animate-spin text-zinc-400" />
					<span v-else-if="k.tool && foundCount(k.id)" class="badge bg-emerald-50 text-emerald-700">{{ t('import.foundBadge', { n: foundCount(k.id) }) }}</span>
					<ChevronRight class="size-4 shrink-0 text-zinc-400" />
				</button>
			</section>

			<!-- 2 · Where exactly -->
			<section v-if="step === 2 && kind">
				<p class="mb-3 text-xs leading-relaxed text-zinc-600">{{ t(`import.kinds.${kind}.how`) }}</p>
				<CloudImportStep v-if="kind === 'cloud'" @found="choose" />
				<template v-else-if="kind === 'urls'">
					<textarea v-model="pasted" rows="6" spellcheck="false" class="field-input h-auto py-2 font-mono text-xs" :placeholder="t('import.pastePlaceholder')" autofocus />
					<div class="mt-2 flex justify-end">
						<button type="button" class="btn-secondary" :disabled="!pasted.trim()" @click="readPasted"><Search class="size-3.5" />{{ t('import.read') }}</button>
					</div>
				</template>
				<div v-else class="flex flex-col gap-2">
					<button v-for="(s, i) in foundFor(kind)" :key="i" type="button" class="kind" @click="choose(s)">
						<span class="min-w-0 flex-1">
							<span class="block text-[13px] font-medium text-zinc-900">{{ sourceLabel(s) }}</span>
							<span class="block text-xs text-zinc-500"
								>{{ t('import.count', { n: s.candidates.length }, s.candidates.length) }}<template v-if="s.projects"> · {{ t('import.projectCount', { n: s.projects.count }, s.projects.count) }}</template></span
							>
							<span v-if="s.path" class="block truncate font-mono text-[10px] text-zinc-400" :title="s.path">{{ s.path }}</span>
						</span>
						<ChevronRight class="size-4 shrink-0 text-zinc-400" />
					</button>
					<p v-if="detecting && KINDS.find(k => k.id === kind)?.tool" class="flex items-center gap-1.5 text-xs text-zinc-400"><Loader2 class="size-3.5 animate-spin" />{{ t('import.detecting') }}</p>
					<p v-else-if="KINDS.find(k => k.id === kind)?.tool && !foundFor(kind).length" class="text-xs text-zinc-500">{{ t('import.noneFound') }}</p>
					<button type="button" class="kind border-dashed" @click="pickFile">
						<span class="grid size-9 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-600"><FileUp class="size-4.5" /></span>
						<span class="min-w-0 flex-1">
							<span class="block text-[13px] font-medium text-zinc-900">{{ t(foundFor(kind).length ? 'import.otherFile' : 'import.file') }}</span>
							<span class="block font-mono text-[11px] text-zinc-500">{{ t(`import.kinds.${kind}.file`) }}</span>
						</span>
					</button>
				</div>
			</section>

			<!-- 2 · Connections -->
			<section v-if="step === 3 && source">
				<h3 class="step">
					{{ sourceLabel(source) }}
					<span class="font-normal text-zinc-400"
						>{{ t('import.found', { n: candidates.length }, candidates.length) }}<template v-if="source.skipped"> · {{ t('import.skipped', { n: source.skipped }, source.skipped) }}</template></span
					>
					<label v-if="candidates.length" class="ml-auto flex cursor-default items-center gap-2 text-xs font-normal text-zinc-500">
						<UiCheckbox :model-value="allChosen" :indeterminate="!allChosen && chosen.size > 0" :label="t('import.all')" @update:model-value="toggleAll" />{{ t('import.all') }}
					</label>
				</h3>
				<p v-if="!candidates.length" class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">{{ t('import.nothingFound') }}</p>
				<ConnectionPickTree v-else v-model:chosen="chosen" :groups="tree" class="max-h-80" />

				<!-- Options -->
				<div v-if="candidates.length" class="mt-4 grid grid-cols-[8rem_1fr] items-start gap-x-4 gap-y-3 text-[13px]">
					<span class="pt-2 text-zinc-500">{{ t('import.category') }}</span>
					<div>
						<div class="w-72"><UiSelect v-model="target" block :label="t('import.category')" :options="targetOptions" /></div>
						<p v-if="newCategories.length" class="mt-1 text-xs text-zinc-500">{{ t('import.newCategories', { names: newCategories.join(', ') }, newCategories.length) }}</p>
					</div>

					<span class="pt-0.5 text-zinc-500">{{ t('import.passwordsLabel') }}</span>
					<div>
						<!-- A tystie file with sealed passwords: opened with the file password. -->
						<div v-if="sealedCount" class="rounded-lg border border-zinc-200 px-3 py-2.5">
							<div v-if="unlocked" class="flex items-center gap-1.5 text-xs text-emerald-700"><LockOpen class="size-3.5" />{{ t('import.secrets.unlocked', { n: sealedCount }, sealedCount) }}</div>
							<template v-else>
								<p class="text-xs text-zinc-600">{{ t('import.secrets.intro', { n: sealedCount }, sealedCount) }}</p>
								<form class="mt-2 flex items-center gap-2" @submit.prevent="unlock">
									<input v-model="secretPassword" type="password" class="field-input h-8 max-w-60 text-xs" :placeholder="t('import.secrets.placeholder')" :aria-invalid="!!unlockError" autocomplete="off" />
									<button type="submit" class="btn-secondary h-8" :disabled="!secretPassword || unlocking"><LockOpen class="size-3.5" />{{ t('import.secrets.unlock') }}</button>
								</form>
								<p v-if="unlockError" class="field-error">{{ unlockError }}</p>
								<p v-else class="mt-1 text-[11px] text-zinc-400">{{ t('import.secrets.skip') }}</p>
							</template>
						</div>
						<p v-else class="pt-0.5 text-xs text-zinc-500">{{ t(withPassword ? 'import.passwordsSome' : 'import.passwordsNone', { n: withPassword }, withPassword) }}</p>
					</div>
				</div>
			</section>
			<p v-if="error" class="field-error">{{ error }}</p>
		</div>
		<template #footer>
			<span v-if="step === 3 && source && picked.length" class="mr-auto text-xs text-zinc-500">
				{{ t('import.summary', { n: picked.length }, picked.length) }}<template v-if="newCategories.length"> · {{ t('import.summaryCategories', { n: newCategories.length }, newCategories.length) }}</template
				><template v-if="withPassword"> · {{ t('import.summaryPasswords', { n: withPassword }, withPassword) }}</template>
			</span>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('import.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="step !== 3 || !source || !picked.length || busy" @click="submit">
				{{ busy ? t('import.importing') : picked.length ? t('import.submit', { n: picked.length }, picked.length) : t('import.short') }}
			</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.step {
		@apply mb-3 flex items-center gap-2 text-[13px] font-medium text-zinc-900;
	}
	.step-number {
		@apply grid size-5 place-items-center rounded-full bg-zinc-100 text-[11px] font-semibold text-zinc-600;
	}
	.kind {
		@apply flex w-full items-center gap-3 rounded-lg border border-zinc-200 px-3 py-2.5 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50;
	}
	.badge {
		@apply inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium whitespace-nowrap;
	}
</style>
