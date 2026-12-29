<script setup lang="ts">
	import { copyToClipboard } from '../../composables/useClipboard';
	import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ClipboardCopy, Copy, LayoutGrid, Maximize, PanelBottom, RefreshCw, Search, SquareTerminal, Table2, Workflow } from 'lucide-vue-next';
	import type { Connection, DiagramLayout, SchemaDiagram } from '../../../shared/ipc';
	import { qualifiedName, selectAll } from '../../../shared/sqlNames';
	import DiagramCanvas from './DiagramCanvas.vue';
	import SchemaConsole from './SchemaConsole.vue';
	import NotConnected from '../workspace/NotConnected.vue';
	import { drawableRelations, layoutDiagram } from './layout';
	import { useExplorer } from '../../composables/useExplorer';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';

	const props = defineProps<{ connection: Connection; schema: string }>();
	const { t } = useI18n();
	const { statusOf, connect, selectConnection, selectTable, selectDiagram, visibleSchemas } = useExplorer();
	const docs = useQueryDocs();
	const { showContextMenu } = useContextMenu();
	const status = computed(() => statusOf(props.connection.id));
	const live = computed(() => status.value === 'connected');

	if (status.value === 'disconnected' || status.value === 'error') void connect(props.connection.id);

	// ---- data: tables and relations from the database, positions from the vault or automatic ----
	const diagram = shallowRef<SchemaDiagram | null>(null);
	const loadError = ref<string>('');
	const loading = ref<boolean>(false);
	const saved = ref<DiagramLayout>({});
	const positions = reactive<DiagramLayout>({});
	const canvas = ref<InstanceType<typeof DiagramCanvas> | null>(null);

	async function load(): Promise<void> {
		loading.value = true;
		loadError.value = '';
		try {
			const [next, layout] = await Promise.all([window.api.connections.diagram(props.connection.id, props.schema), window.api.connections.diagramLayout(props.connection.id, props.schema)]);
			saved.value = layout;
			applyLayout(next);
			diagram.value = next;
			await nextTick();
			canvas.value?.fit();
		} catch (err) {
			loadError.value = (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
		} finally {
			loading.value = false;
		}
	}
	function applyLayout(next: SchemaDiagram): void {
		for (const key of Object.keys(positions)) delete positions[key];
		Object.assign(positions, layoutDiagram(next, props.schema, saved.value));
	}
	watch(
		() => [live.value, props.schema],
		() => {
			if (live.value) void load();
		},
		{ immediate: true },
	);

	// ---- moving tables; positions are saved shortly after a drag ends ----
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	function moved(table: string): void {
		saved.value = { ...saved.value, [table]: { ...positions[table] } };
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void window.api.connections.saveDiagramLayout(props.connection.id, props.schema, saved.value), 400);
	}
	onBeforeUnmount(() => {
		if (saveTimer) {
			clearTimeout(saveTimer);
			void window.api.connections.saveDiagramLayout(props.connection.id, props.schema, saved.value);
		}
	});
	async function autoLayout(): Promise<void> {
		if (!diagram.value) return;
		saved.value = {};
		clearTimeout(saveTimer);
		await window.api.connections.saveDiagramLayout(props.connection.id, props.schema, {});
		applyLayout(diagram.value);
		await nextTick();
		canvas.value?.fit();
	}

	const selected = ref<string | null>(null);
	const relationCount = computed(() => (diagram.value ? drawableRelations(diagram.value, props.schema).length : 0));

	// ---- finding a table ----
	const search = ref<string>('');
	const matches = computed(() => {
		const q = search.value.trim().toLowerCase();
		return q && diagram.value ? diagram.value.tables.filter(x => x.name.toLowerCase().includes(q)) : [];
	});
	function findNext(): void {
		const list = matches.value;
		if (list.length === 0) return;
		const index = list.findIndex(x => x.name === selected.value);
		const next = list[(index + 1) % list.length];
		selected.value = next.name;
		canvas.value?.focus(next.name);
	}

	// ---- schema console, kept per connection and schema while the window is open ----
	const consoleOpen = ref<boolean>(consoleState.open);
	const consoleText = computed<string>({
		get: () => consoleState.texts.get(`${props.connection.id}|${props.schema}`) ?? '',
		set: value => consoleState.texts.set(`${props.connection.id}|${props.schema}`, value),
	});
	watch(consoleOpen, open => (consoleState.open = open));
	const consoleHeight = ref<number>(consoleState.height);
	const body = ref<HTMLElement | null>(null);
	function startResize(event: PointerEvent): void {
		const box = body.value?.getBoundingClientRect();
		if (!box) return;
		const move = (e: PointerEvent): void => {
			consoleHeight.value = consoleState.height = Math.min(box.height - 120, Math.max(140, box.bottom - e.clientY));
		};
		const up = (): void => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
		event.preventDefault();
	}
	const insertIntoConsole = (sql: string): void => {
		consoleText.value = consoleText.value.trim() ? `${consoleText.value.trimEnd()}\n\n${sql}` : sql;
		consoleOpen.value = true;
	};

	// ---- menus ----
	async function tableMenu(event: MouseEvent, table: string): Promise<void> {
		selected.value = table;
		const engine = props.connection.engine;
		const items: ContextMenuItem[] = [
			{ id: 'open', label: t('explorer.tree.showData'), icon: Table2 },
			{ id: 'console', label: t('query.openInConsole'), icon: SquareTerminal },
			{ id: 'insert', label: t('diagram.insertSelect'), icon: PanelBottom },
			{ type: 'separator' },
			{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
			{ id: 'copySelect', label: t('explorer.tree.copySelect'), icon: ClipboardCopy },
		];
		const actions: Record<string, () => unknown> = {
			open: () => selectTable({ connectionId: props.connection.id, schema: props.schema, table }),
			console: () => docs.newConsole(props.connection.id, table, `${selectAll(engine, props.schema, table)};\n`),
			insert: () => insertIntoConsole(`${selectAll(engine, props.schema, table, 100)};`),
			copyName: () => copyToClipboard(qualifiedName(engine, props.schema, table)),
			copySelect: () => copyToClipboard(selectAll(engine, props.schema, table)),
		};
		const choice = await showContextMenu(event, items);
		if (choice) await actions[choice]?.();
	}
	async function backgroundMenu(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'fit', label: t('diagram.fit'), icon: Maximize },
			{ id: 'layout', label: t('diagram.autoLayout'), icon: LayoutGrid },
		]);
		if (choice === 'fit') canvas.value?.fit();
		if (choice === 'layout') await autoLayout();
	}
	async function schemaMenu(event: MouseEvent): Promise<void> {
		const names = visibleSchemas(props.connection).map(s => s.name);
		const choice = await showContextMenu(
			event,
			names.map(name => ({ id: name, label: name, checked: name === props.schema })),
		);
		if (choice && choice !== props.schema) selectDiagram(props.connection.id, choice);
	}
</script>

<script lang="ts">
	// Shared by all diagram pages of the window.
	const consoleState = { open: false, height: 260, texts: new Map<string, string>() };
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3">
			<Workflow class="mr-1 size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<span class="text-zinc-300">/</span>
				<button type="button" class="flex items-center gap-0.5 truncate hover:text-zinc-900" @click="schemaMenu"> {{ schema }} <ChevronDown class="size-3.5 shrink-0" /> </button>
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ t('diagram.title') }}</span>
			</p>
			<span class="ml-auto" />
			<label v-if="diagram" class="mr-1 flex h-7 w-52 items-center gap-1.5 rounded-md border border-zinc-200 px-2 focus-within:border-zinc-400">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input v-model="search" class="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-zinc-400" :placeholder="t('diagram.find')" spellcheck="false" @keydown.enter.prevent="findNext" />
				<span v-if="search.trim()" class="text-[11px] text-zinc-400 tabular-nums">{{ matches.length }}</span>
			</label>
			<button type="button" class="tool" :title="t('diagram.autoLayout')" :disabled="!diagram" @click="autoLayout"><LayoutGrid class="size-4" /></button>
			<button type="button" class="tool" :title="t('data.refresh')" :disabled="!live || loading" @click="load"><RefreshCw class="size-4" :class="{ 'animate-spin': loading }" /></button>
			<button type="button" class="tool" :class="consoleOpen ? 'bg-zinc-100 text-zinc-900' : ''" :title="t('diagram.console')" :aria-pressed="consoleOpen" @click="consoleOpen = !consoleOpen">
				<PanelBottom class="size-4" />
			</button>
		</div>

		<div ref="body" class="flex min-h-0 flex-1 flex-col">
			<div class="relative min-h-0 flex-1">
				<NotConnected v-if="!live" class="m-6" :status="status" :connection-id="connection.id" />
				<p v-else-if="loadError" class="px-3 py-2 text-danger" data-selectable>{{ loadError }}</p>
				<p v-else-if="!diagram" class="px-3 py-3 text-zinc-400">{{ t('data.loading') }}</p>
				<p v-else-if="diagram.tables.length === 0" class="px-3 py-3 text-zinc-400">{{ t('diagram.empty') }}</p>
				<template v-else>
					<DiagramCanvas
						ref="canvas"
						:diagram="diagram"
						:schema="schema"
						:positions="positions"
						:selected="selected"
						@move="(table, x, y) => (positions[table] = { x, y })"
						@moved="moved"
						@select="table => (selected = table)"
						@open="table => selectTable({ connectionId: connection.id, schema, table })"
						@table-menu="tableMenu"
						@background-menu="backgroundMenu"
					/>
					<p class="pointer-events-none absolute right-4 bottom-4 rounded-md bg-white/85 px-2 py-1 text-xs text-zinc-500 tabular-nums">
						{{ t('diagram.summary', { tables: diagram.tables.length, relations: relationCount }) }}
					</p>
				</template>
			</div>
			<template v-if="consoleOpen">
				<div class="h-1 shrink-0 cursor-row-resize bg-zinc-100 hover:bg-zinc-200" @pointerdown="startResize" />
				<div class="shrink-0" :style="{ height: `${consoleHeight}px` }">
					<SchemaConsole v-model="consoleText" :connection="connection" :live="live" @close="consoleOpen = false" />
				</div>
			</template>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
