<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Cloud, RefreshCw } from 'lucide-vue-next';
	import { INSTALL_HINTS, installNote, TOOLS_OF, type DumpTool, type ToolInfo, type ToolPaths } from '../../../shared/backup';
	import { CLI_INSTALL_HINTS, CLI_TOOLS, cliInstallNote, type CliTool, type CliToolInfo } from '../../../shared/cliTools';
	import type { PlatformId } from '../../../shared/platforms';
	import EngineBadge from '../ui/EngineBadge.vue';
	import ToolGroup from './ToolGroup.vue';
	import ToolRow from './ToolRow.vue';
	import { showToast } from '../../composables/useToast';
	import { useCliTools } from '../../composables/useCliTools';
	import { cleanError } from '../query/useStatementRunner';
	import { platform } from '../../platform';

	/**
	 * Where the external programs are: pg_dump, mysqldump, mongodump and friends grouped by database, and
	 * the CLIs of the tunnels and the cloud import. One quiet row per tool (ToolRow).
	 */
	const { t } = useI18n();
	const cli = useCliTools();
	const tools = ref<ToolInfo[]>([]);
	const paths = ref<ToolPaths>({});
	const loading = ref<boolean>(false);

	/** `fresh`: "Search again", the CLIs' versions are asked again too. */
	async function load(fresh: boolean = false): Promise<void> {
		loading.value = true;
		try {
			const [prefs, list] = await Promise.all([window.api.preferences.get(), window.api.backup.tools(), cli.refresh(fresh)]);
			paths.value = { ...(prefs.toolPaths ?? {}) };
			tools.value = list;
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		} finally {
			loading.value = false;
		}
	}
	onMounted(() => void load());

	const GROUPS: { family: keyof typeof TOOLS_OF; engine: PlatformId; label: string }[] = [
		{ family: 'postgres', engine: 'postgres', label: 'PostgreSQL' },
		{ family: 'mysql', engine: 'mysql', label: 'MySQL / MariaDB' },
		{ family: 'mongodb', engine: 'mongodb', label: 'MongoDB' },
	];
	const groups = computed(() =>
		GROUPS.map(g => {
			const list = TOOLS_OF[g.family].map(name => tools.value.find(x => x.tool === name)).filter((x): x is ToolInfo => !!x);
			const missing = list.some(x => !x.path);
			const note = missing ? installNote(TOOLS_OF[g.family][0], platform) : null;
			return { ...g, tools: list, found: list.filter(x => x.path).length, commands: missing ? installCommands(g.family) : [], installNote: note ? t(`backup.installNotes.${note}`) : null };
		}).filter(g => g.tools.length),
	);

	/** The install commands of a group on this system: alternatives, except `brew tap` which belongs to the command after it. */
	function installCommands(family: keyof typeof TOOLS_OF): string[] {
		const hints = INSTALL_HINTS[platform][TOOLS_OF[family][0]];
		const out: string[] = [];
		for (let i = 0; i < hints.length; i++) out.push(hints[i].startsWith('brew tap') && hints[i + 1] ? `${hints[i]} && ${hints[++i]}` : hints[i]);
		return out;
	}

	// ---- cloud and tunnel CLIs ----
	const cliTools = computed(() => CLI_TOOLS.map(name => cli.tools.value.find(x => x.tool === name)).filter((x): x is CliToolInfo => !!x));
	/** One command per missing tool: they install different things. */
	const cliCommands = computed(() => cliTools.value.filter(x => !x.path).map(x => CLI_INSTALL_HINTS[platform][x.tool][0]));
	/** Notes for the missing ones (Linux: gcloud and az need their vendor's package repository first). */
	const cliNotes = computed(() => [...new Set(cliTools.value.filter(x => !x.path).map(x => cliInstallNote(x.tool, platform)))].filter(n => !!n).map(n => t(`cliTools.installNotes.${n}`)));

	async function save(tool: DumpTool | CliTool, value: string): Promise<void> {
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
	async function browse(tool: DumpTool | CliTool): Promise<void> {
		const picked = await ((CLI_TOOLS as readonly string[]).includes(tool) ? window.api.cliTools.pick(tool as CliTool) : window.api.backup.pickTool(tool as DumpTool));
		if (picked) await save(tool, picked);
	}
</script>

<template>
	<div class="flex flex-col gap-6">
		<div class="flex items-center justify-end">
			<button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :disabled="loading" @click="load(true)">
				<RefreshCw class="size-3.5" :class="loading && 'animate-spin'" />{{ t('backup.settings.refresh') }}
			</button>
		</div>

		<ToolGroup v-for="group in groups" :key="group.family" :label="group.label" :found="group.found" :total="group.tools.length" :commands="group.commands">
			<template #icon><EngineBadge :engine="group.engine" /></template>
			<ToolRow v-for="tool in group.tools" :key="tool.tool" :name="tool.tool" :info="tool" :custom="paths[tool.tool] ?? ''" @save="save(tool.tool, $event)" @browse="browse(tool.tool)" />
			<template v-if="group.family === 'postgres' || group.installNote" #note>
				<p v-if="group.installNote" class="text-[11px] leading-relaxed text-zinc-400">{{ group.installNote }}</p>
				<p v-if="group.family === 'postgres'" class="text-[11px] leading-relaxed text-zinc-400">{{ t('backup.settings.versionNote') }}</p>
			</template>
		</ToolGroup>

		<ToolGroup v-if="cliTools.length" :label="t('cliTools.group')" :found="cliTools.filter(x => x.path).length" :total="cliTools.length" :commands="cliCommands" separate>
			<template #icon><Cloud class="size-4 shrink-0 text-zinc-500" /></template>
			<ToolRow v-for="tool in cliTools" :key="tool.tool" :name="tool.tool" :info="tool" :custom="paths[tool.tool] ?? ''" :uses="t(`cliTools.uses.${tool.tool}`)" name-width="w-44" @save="save(tool.tool, $event)" @browse="browse(tool.tool)" />
			<template v-if="cliNotes.length" #note>
				<p v-for="note in cliNotes" :key="note" class="text-[11px] leading-relaxed text-zinc-400">{{ note }}</p>
			</template>
		</ToolGroup>
	</div>
</template>
