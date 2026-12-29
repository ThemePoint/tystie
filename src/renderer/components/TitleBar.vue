<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CircleQuestionMark, Logs, Search, Settings, Sparkle, Unplug } from 'lucide-vue-next';
	import logo from '../../../assets/logo.svg';
	import Wordmark from './ui/Wordmark.vue';
	import { useLogs } from '../composables/useLogs';
	import CategoryDot from './ui/CategoryDot.vue';
	import EngineBadge from './ui/EngineBadge.vue';
	import AccountMenu from './AccountMenu.vue';
	import { useContextMenu, type ContextMenuItem } from '../composables/useContextMenu';
	import { useExplorer } from '../composables/useExplorer';
	import { useView } from '../composables/useView';
	import { useCopilot } from '../composables/useCopilot';
	import { usePalette } from './palette/usePalette';
	import { isMac } from '../platform';
	import { shortcut } from '../keys';

	const { t } = useI18n();
	const { selectedConnection, categoryById, connectedCount, connections, sessions, selectConnection, disconnect } = useExplorer();
	const { showContextMenu } = useContextMenu();

	// The pill lists the open connections: one opens it in the explorer, the last item closes them all.
	async function openConnected(event: MouseEvent): Promise<void> {
		const open = connections.value.filter(c => sessions.get(c.id)?.status === 'connected');
		if (!open.length) return;
		const items: ContextMenuItem[] = [...open.map(c => ({ id: `open:${c.id}`, label: c.name })), { type: 'separator' }, { id: 'all', label: t('titleBar.disconnectAll', open.length), icon: Unplug, danger: true }];
		const choice = await showContextMenu(event, items);
		if (choice === 'all') await Promise.all(open.map(c => disconnect(c.id)));
		else if (choice?.startsWith('open:')) selectConnection(choice.slice(5));
	}
	const { view, openSettings, closeSettings } = useView();
	const logs = useLogs();
	const copilot = useCopilot();
	const palette = usePalette();

	// macOS draws the traffic lights inside the bar at the left, Windows and Linux their window buttons at the right (see window.ts).
	const category = computed(() => (selectedConnection.value ? categoryById(selectedConnection.value.categoryId) : undefined));
</script>

<template>
	<header class="app-drag flex h-12 shrink-0 items-center" :class="isMac ? 'pr-3' : 'window-controls-gap'">
		<!-- Same width as the explorer below, so the breadcrumb starts flush with the main panel. -->
		<div class="flex h-full w-72 shrink-0 items-center gap-2" :class="isMac ? 'pl-[88px]' : 'pl-5'">
			<!-- Optically centred on the traffic lights (their middle is 24.5px down): the bird and the letters'
			     x-height sit 1px low in a plain flex centre, hence the nudge. -->
			<span class="flex -translate-y-px items-center gap-1.5">
				<img :src="logo" alt="" class="app-logo size-[22px] shrink-0" draggable="false" />
				<Wordmark class="text-[15px] text-zinc-900" />
			</span>
		</div>

		<div v-if="selectedConnection" class="flex min-w-0 items-center gap-2">
			<EngineBadge :engine="selectedConnection.engine" />
			<span class="truncate font-medium">{{ selectedConnection.name }}</span>
			<span v-if="category" class="flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-xs text-zinc-600">
				<CategoryDot :color="category.color" />
				{{ category.name }}
			</span>
		</div>

		<div class="ml-auto flex items-center gap-1.5">
			<button
				type="button"
				class="app-no-drag mr-1 flex items-center gap-2 rounded-full border border-zinc-200 bg-white px-3 py-1 text-xs font-medium transition-colors enabled:hover:border-zinc-300 enabled:hover:bg-zinc-50"
				:disabled="!connectedCount"
				aria-haspopup="menu"
				@click="openConnected"
			>
				<span class="size-2 rounded-full" :class="connectedCount ? 'bg-emerald-500' : 'bg-zinc-300'" />
				{{ t('titleBar.connectedCount', connectedCount) }}
			</button>
			<button type="button" :title="`${t('palette.open')} (${shortcut('Mod-k')})`" class="icon-button" @click="palette.show()">
				<Search class="size-4" />
			</button>
			<button type="button" :title="`${t('copilot.toggle')} (${shortcut('Mod-j')})`" class="icon-button" :class="{ 'bg-zinc-200/70': copilot.open.value }" :aria-pressed="copilot.open.value" @click="copilot.toggle()">
				<!-- Open: in the accent colour, so it reads as "on" at a glance. -->
				<Sparkle class="size-4" :class="{ 'text-emerald-600': copilot.open.value }" />
			</button>
			<button type="button" :title="`${t('titleBar.logs')} (${shortcut('Shift-Mod-l')})`" class="icon-button" @click="logs.openLogs()">
				<Logs class="size-4" />
			</button>
			<button type="button" :title="t('titleBar.help')" class="icon-button">
				<CircleQuestionMark class="size-4" />
			</button>
			<button type="button" :title="t('titleBar.settings')" class="icon-button" :class="{ 'bg-zinc-200/70 text-zinc-800': view === 'settings' }" @click="view === 'settings' ? closeSettings() : openSettings()">
				<Settings class="size-4" />
			</button>
			<AccountMenu />
		</div>
	</header>
</template>

<style scoped>
	@reference '../style.css';

	/* Room for the window buttons Electron draws over the bar (titleBarOverlay): their width comes from the
	   titlebar-area env() values. 138px (three Windows buttons) if they are missing. */
	.window-controls-gap {
		padding-right: calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 138px)) + 0.75rem);
	}

	.icon-button {
		@apply app-no-drag grid size-8 place-items-center rounded-full text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-800;
	}
</style>
