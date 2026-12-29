<script setup lang="ts">
	import { computed, nextTick, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy, FolderOpen, Pencil, RefreshCw, RotateCcw } from 'lucide-vue-next';
	import { INSTALL_HINTS, TOOLS_OF, type DumpTool, type ToolInfo, type ToolPaths } from '../../../shared/backup';
	import type { PlatformId } from '../../../shared/platforms';
	import EngineBadge from '../ui/EngineBadge.vue';
	import { showToast } from '../../composables/useToast';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * Where pg_dump, mysqldump, mongodump and friends are, grouped by database. One quiet row per tool;
	 * an own path is typed in only when wanted (the pencil), and overrides what was found.
	 */
	const { t } = useI18n();
	const tools = ref<ToolInfo[]>([]);
	const paths = ref<ToolPaths>({});
	const loading = ref<boolean>(false);

	async function load(): Promise<void> {
		loading.value = true;
		try {
			const [prefs, list] = await Promise.all([window.api.preferences.get(), window.api.backup.tools()]);
			paths.value = { ...(prefs.toolPaths ?? {}) };
			tools.value = list;
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const GROUPS: { family: keyof typeof TOOLS_OF; engine: PlatformId; label: string }[] = [
		{ family: 'postgres', engine: 'postgres', label: 'PostgreSQL' },
		{ family: 'mysql', engine: 'mysql', label: 'MySQL / MariaDB' },
		{ family: 'mongodb', engine: 'mongodb', label: 'MongoDB' },
	];
	const groups = computed(() =>
		GROUPS.map(g => {
			const list = TOOLS_OF[g.family].map(name => tools.value.find(x => x.tool === name)).filter((x): x is ToolInfo => !!x);
			return { ...g, tools: list, found: list.filter(x => x.path).length, missing: list.some(x => !x.path) };
		}).filter(g => g.tools.length),
	);

	/** The install commands of a group: alternatives, except `brew tap` which belongs to the command after it. */
	function installCommands(family: keyof typeof TOOLS_OF): string[] {
		const hints = INSTALL_HINTS[TOOLS_OF[family][0]];
		const out: string[] = [];
		for (let i = 0; i < hints.length; i++) out.push(hints[i].startsWith('brew tap') && hints[i + 1] ? `${hints[i]} && ${hints[++i]}` : hints[i]);
		return out;
	}

	// ---- an own path, typed in place ----
	const editing = ref<DumpTool | null>(null);
	const draft = ref<string>('');
	const input = ref<HTMLInputElement[] | null>(null);
	async function edit(tool: ToolInfo): Promise<void> {
		editing.value = tool.tool;
		draft.value = paths.value[tool.tool] ?? tool.path ?? '';
		await nextTick();
		input.value?.[0]?.select();
	}
	async function commit(): Promise<void> {
		const tool = editing.value;
		if (!tool) return;
		editing.value = null;
		const found = tools.value.find(x => x.tool === tool);
		const value = draft.value.trim();
		// Unchanged, or just the found path again: nothing to store.
		if (value === (paths.value[tool] ?? '') || (!paths.value[tool] && value === (found?.path ?? ''))) return;
		await save(tool, value);
	}
	async function save(tool: DumpTool, value: string): Promise<void> {
		const next: ToolPaths = { ...paths.value };
		if (value.trim()) next[tool] = value.trim();
		else delete next[tool];
		try {
			await window.api.preferences.update({ toolPaths: next });
			await load();
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
	}
	async function browse(tool: DumpTool): Promise<void> {
		const picked = await window.api.backup.pickTool(tool);
		if (picked) await save(tool, picked);
	}

	const iconButton = 'grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900';
</script>

<template>
	<div class="flex flex-col gap-6">
		<div class="flex items-center justify-end">
			<button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="loading && 'animate-spin'" />{{ t('backup.settings.refresh') }}
			</button>
		</div>

		<section v-for="group in groups" :key="group.family" class="-mt-3 flex flex-col gap-2">
			<div class="flex h-6 items-center gap-2">
				<EngineBadge :engine="group.engine" />
				<h3 class="font-medium text-zinc-700">{{ group.label }}</h3>
				<span class="font-mono text-[11px] text-zinc-400 tabular-nums">{{ group.found }}/{{ group.tools.length }}</span>
			</div>

			<ul class="divide-y divide-zinc-100 rounded-lg border border-zinc-200">
				<li v-for="tool in group.tools" :key="tool.tool" class="group/row">
					<div class="flex min-h-10 items-center gap-3 px-3 py-1.5">
						<span class="size-1.5 shrink-0 rounded-full" :class="tool.path ? 'bg-emerald-500' : 'bg-amber-500'" />
						<span class="w-28 shrink-0 font-mono text-xs font-medium text-zinc-800">{{ tool.tool }}</span>
						<div class="min-w-0 flex-1">
							<input
								v-if="editing === tool.tool"
								ref="input"
								v-model="draft"
								class="h-7 w-full rounded-md border border-zinc-300 bg-white px-2 font-mono text-[11px] outline-none focus:border-zinc-500"
								spellcheck="false"
								autocomplete="off"
								:placeholder="t('backup.settings.path')"
								@keydown.enter.prevent="commit"
								@keydown.esc.prevent="editing = null"
								@blur="commit"
							/>
							<template v-else-if="tool.path">
								<p class="truncate text-xs text-zinc-700 tabular-nums" data-selectable>{{ tool.version }}</p>
								<p class="truncate font-mono text-[11px] text-zinc-400" :title="tool.path" data-selectable>{{ tool.path }}</p>
							</template>
							<p v-else class="text-xs text-amber-700">{{ t('backup.settings.missing') }}</p>
						</div>
						<span v-if="tool.source === 'custom'" class="shrink-0 text-[11px] text-zinc-500">{{ t('backup.settings.custom') }}</span>
						<div v-if="editing !== tool.tool" class="flex shrink-0 items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
							<button type="button" :class="iconButton" :title="t('backup.settings.editPath')" @click="edit(tool)"><Pencil class="size-3.5" /></button>
							<button type="button" :class="iconButton" :title="t('backup.settings.browse')" @click="browse(tool.tool)"><FolderOpen class="size-3.5" /></button>
							<button v-if="paths[tool.tool]" type="button" :class="iconButton" :title="t('backup.settings.reset')" @click="save(tool.tool, '')"><RotateCcw class="size-3.5" /></button>
						</div>
					</div>
					<p v-if="tool.customError" class="px-3 pb-2 pl-[2.375rem] text-[11px] text-rose-600">
						{{ t('backup.issues.customPathUnusable', { tool: tool.tool, reason: t(`backup.settings.reasons.${tool.customError}`) }) }}
					</p>
					<p v-if="tool.others.length" class="truncate px-3 pb-2 pl-[2.375rem] text-[11px] text-zinc-400" :title="tool.others.join('\n')">{{ t('backup.settings.others', { paths: tool.others.join(', ') }) }}</p>
				</li>
			</ul>

			<div v-if="group.missing" class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
				<span>{{ t('backup.settings.installWith') }}</span>
				<template v-for="(command, i) in installCommands(group.family)" :key="command">
					<span v-if="i > 0" class="text-zinc-400">{{ t('backup.settings.or') }}</span>
					<button type="button" class="group/cmd inline-flex h-6 items-center gap-1.5 rounded-md bg-zinc-100 px-2 font-mono text-[11px] text-zinc-700 hover:bg-zinc-200" :title="t('backup.settings.copy')" @click="copyToClipboard(command)">
						{{ command }}<Copy class="size-3 text-zinc-400 group-hover/cmd:text-zinc-700" />
					</button>
				</template>
			</div>
			<p v-if="group.family === 'postgres'" class="text-[11px] leading-relaxed text-zinc-400">{{ t('backup.settings.versionNote') }}</p>
		</section>
	</div>
</template>
