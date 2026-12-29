<script setup lang="ts">
	import { computed, nextTick, onMounted, ref, watch } from 'vue';
	import { useBoards } from '../../composables/useBoards';
	import { useI18n } from 'vue-i18n';
	import { ArrowUp, History, LayoutDashboard, Settings2, ShieldCheck, Sparkle, SquarePen, Square, X } from 'lucide-vue-next';
	import { COPILOT_MIN_WIDTH, useCopilot } from '../../composables/useCopilot';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { showToast } from '../../composables/useToast';
	import { useView } from '../../composables/useView';
	import { useTabs } from '../../composables/useTabs';
	import { hasQueries, isSqlPlatform } from '../../../shared/platforms';
	import EngineBadge from '../ui/EngineBadge.vue';
	import CopilotMessage from './CopilotMessage.vue';
	import CopilotChats from './CopilotChats.vue';
	import { shortcut } from '../../keys';

	const { t } = useI18n();
	const boards = useBoards();
	const copilot = useCopilot();
	const { width, messages, draft, streaming, connection, objectName, settings, configured, modelLabel } = copilot;
	const docs = useQueryDocs();
	const { openSettings } = useView();
	const tabsState = useTabs();
	const activeTab = () => tabsState.tabs.value.find(tab => tab.key === tabsState.activeKey.value) ?? null;
	/** Composing is possible once a provider is set up and the privacy notice was read. */
	const ready = computed(() => configured.value && !!settings.value?.noticeAccepted);
	onMounted(() => void copilot.loadSettings());

	// ---- width: dragged at the left edge; the explorer and some of the main card always stay visible ----
	const EXPLORER = 288;
	const KEEP_MAIN = 420;
	const maxWidth = (): number => Math.max(COPILOT_MIN_WIDTH, Math.min(720, window.innerWidth - EXPLORER - KEEP_MAIN));
	function startResize(event: PointerEvent): void {
		const handle = event.currentTarget as HTMLElement;
		handle.setPointerCapture(event.pointerId);
		const startX = event.clientX;
		const startWidth = width.value;
		const move = (e: PointerEvent): void => {
			width.value = Math.round(Math.max(COPILOT_MIN_WIDTH, Math.min(maxWidth(), startWidth + startX - e.clientX)));
		};
		const stop = (): void => {
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', stop);
			copilot.saveWidth();
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', stop);
	}

	// ---- what it "sees" ----
	/** The conversation list, shown in place of the chat. */
	const showHistory = ref<boolean>(false);
	/** The open View, when that is what the copilot looks at (it then sees its widgets and connections). */
	const board = computed(() => {
		const tab = activeTab();
		return tab?.kind === 'board' ? (boards.boards.value.find(b => b.id === tab.id) ?? null) : null;
	});
	const contextLabel = computed(() => {
		if (board.value) return t('copilot.chats.inView', { name: board.value.name });
		if (!connection.value) return t('copilot.noContext');
		return objectName.value ? `${connection.value.name} · ${objectName.value}` : connection.value.name;
	});

	interface Suggestion {
		label: string;
		/** Puts the text into the composer to be finished instead of sending it. */
		fill?: boolean;
	}
	const suggestions = computed<Suggestion[]>(() => {
		const c = connection.value;
		if (c && isSqlPlatform(c.engine)) {
			const tab = activeTab();
			const table = tab?.kind === 'table' && tab.table ? tab.table : null;
			return [
				...(tab?.kind === 'console' || tab?.kind === 'file' || tab?.kind === 'virtual' ? [{ label: t('copilot.suggest.sqlExplain') }] : []),
				table ? { label: t('copilot.suggest.describe', { table }) } : { label: t('copilot.suggest.overview') },
				{ label: table ? t('copilot.suggest.sqlWriteFor', { table }) : t('copilot.suggest.sqlWrite'), fill: true },
				{ label: t('copilot.suggest.virtualView'), fill: true },
			];
		}
		return [{ label: t('copilot.suggest.connections') }, { label: t('copilot.suggest.capabilities') }];
	});
	function pick(suggestion: Suggestion): void {
		if (!suggestion.fill) return void copilot.send(suggestion.label);
		draft.value = `${suggestion.label.replace(/…$/, '').trimEnd()} `;
		void nextTick(() => {
			autosize();
			composer.value?.focus();
		});
	}

	// ---- code block actions ----
	const canInsert = computed(() => !!connection.value && isSqlPlatform(connection.value.engine) && hasQueries(connection.value.engine));
	async function insert(sql: string): Promise<void> {
		if (!connection.value) return;
		await docs.newConsole(connection.value.id, t('copilot.consoleName'), `${sql}\n`);
		showToast(t('copilot.inserted'));
	}
	const copy = (sql: string): void => void copyToClipboard(sql);

	// ---- thread: follows the newest text unless scrolled up ----
	const thread = ref<HTMLElement | null>(null);
	let pinned = true;
	const onScroll = (): void => {
		const el = thread.value;
		if (el) pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
	};
	watch(
		() => {
			const last = messages.value.at(-1);
			const part = last?.parts.at(-1);
			return [messages.value.length, last?.parts.length ?? 0, part?.type === 'text' ? part.text.length : (part?.step.status ?? ''), last?.pending ? 1 : 0];
		},
		(next, previous) => {
			// A new question always scrolls down.
			if (next[0] !== previous?.[0]) pinned = true;
			if (!pinned) return;
			void nextTick(() => thread.value?.scrollTo({ top: thread.value.scrollHeight }));
		},
	);

	// ---- composer ----
	const composer = ref<HTMLTextAreaElement | null>(null);
	function autosize(): void {
		const el = composer.value;
		if (!el) return;
		el.style.height = 'auto';
		el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
	}
	watch(draft, () => void nextTick(autosize));
	function onComposerKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		void copilot.send();
	}
	watch(copilot.focusRequest, () => void nextTick(() => composer.value?.focus()));
	onMounted(() => composer.value?.focus());

	// Escape belongs to the copilot while focus is in it: it stops a reply and never reaches the app's own panels.
	function onEscape(): void {
		if (streaming.value) copilot.stop();
		else composer.value?.focus();
	}
</script>

<template>
	<aside class="relative mr-2 mb-2 flex shrink-0 flex-col" :style="{ width: `${width}px` }" :aria-label="t('copilot.title')" @keydown.esc.stop="onEscape">
		<!-- Drag handle in the gap between the two cards. -->
		<div class="group absolute inset-y-0 -left-2 z-10 w-2 cursor-col-resize" role="separator" aria-orientation="vertical" :title="t('copilot.resize')" @pointerdown.prevent="startResize" @dblclick="copilot.resetWidth()">
			<span class="absolute inset-y-3 left-[3px] w-0.5 rounded-full group-hover:bg-zinc-300" />
		</div>

		<div class="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
			<header class="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-200 pr-1.5 pl-3.5">
				<span class="shrink-0 font-semibold">{{ t('copilot.title') }}</span>
				<span class="flex min-w-0 items-center gap-1.5 rounded-md border border-zinc-200 px-1.5 py-0.5 text-xs text-zinc-600" :title="t('copilot.sees', { what: contextLabel })">
					<LayoutDashboard v-if="board" class="size-3.5 shrink-0 text-zinc-500" />
					<EngineBadge v-else-if="connection" :engine="connection.engine" class="scale-90" />
					<span class="truncate">{{ contextLabel }}</span>
				</span>
				<div class="ml-auto flex shrink-0 items-center">
					<button type="button" class="header-button" :class="{ 'bg-zinc-100 text-zinc-800': showHistory }" :title="t('copilot.chats.title')" :aria-pressed="showHistory" @click="showHistory = !showHistory">
						<History class="size-4" />
					</button>
					<button
						type="button"
						class="header-button"
						:title="t('copilot.newChat')"
						:disabled="!messages.length"
						@click="
							copilot.newChat();
							showHistory = false;
						"
					>
						<SquarePen class="size-4" />
					</button>
					<button type="button" class="header-button" :title="`${t('copilot.close')} (${shortcut('Mod-j')})`" @click="copilot.close()">
						<X class="size-4" />
					</button>
				</div>
			</header>

			<CopilotChats v-if="showHistory" @close="showHistory = false" />
			<div v-show="!showHistory" ref="thread" class="min-h-0 flex-1 overflow-y-auto" @scroll="onScroll">
				<div v-if="!messages.length && settings && !configured" class="flex h-full flex-col justify-end px-4 pb-4">
					<div class="rounded-lg border border-zinc-200 p-3.5">
						<div class="flex items-center gap-2 font-medium"><Sparkle class="size-4 text-zinc-500" />{{ t('copilot.setup.title') }}</div>
						<p class="mt-1.5 text-zinc-600">{{ t('copilot.setup.text') }}</p>
						<button type="button" class="btn-secondary mt-3 h-8 px-3" @click="openSettings('copilot')">
							<Settings2 class="size-4" />
							{{ t('copilot.setup.action') }}
						</button>
					</div>
				</div>
				<div v-else-if="!messages.length && settings && !settings.noticeAccepted" class="flex h-full flex-col justify-end px-4 pb-4">
					<div class="rounded-lg border border-zinc-200 p-3.5">
						<div class="flex items-center gap-2 font-medium"><ShieldCheck class="size-4 text-zinc-500" />{{ t('copilot.notice.title') }}</div>
						<p class="mt-1.5 text-zinc-600">{{ t('copilot.notice.text', { provider: t(`settings.copilot.providers.${settings.provider}`) }) }}</p>
						<p class="mt-1.5 text-zinc-600">{{ t('copilot.notice.writes') }}</p>
						<button type="button" class="btn-primary mt-3 h-8 px-3" @click="copilot.acceptNotice()">{{ t('copilot.notice.accept') }}</button>
					</div>
				</div>
				<div v-else-if="!messages.length" class="flex h-full flex-col justify-end px-4 pb-4">
					<div class="mb-3 flex items-center gap-2 text-zinc-500">
						<Sparkle class="size-4" />
						<span>{{ connection ? t('copilot.emptyWith', { name: connection.name }) : t('copilot.empty') }}</span>
					</div>
					<div class="flex flex-col items-start gap-1.5">
						<button v-for="s in suggestions" :key="s.label" type="button" class="max-w-full truncate rounded-lg border border-zinc-200 px-2.5 py-1.5 text-left text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50" @click="pick(s)">
							{{ s.label }}
						</button>
					</div>
				</div>
				<div v-else class="space-y-5 px-4 py-4">
					<CopilotMessage v-for="m in messages" :key="m.id" :message="m" :engine="connection?.engine" :can-insert="canInsert" @insert="insert" @copy="copy" />
				</div>
			</div>

			<footer v-show="!showHistory" class="shrink-0 px-3 pb-2.5">
				<div class="flex items-end gap-2 rounded-lg border border-zinc-200 bg-white py-1.5 pr-1.5 pl-3 focus-within:border-zinc-400">
					<textarea
						ref="composer"
						v-model="draft"
						rows="1"
						class="max-h-40 min-h-[22px] flex-1 resize-none bg-transparent py-0.5 leading-[20px] outline-none placeholder:text-zinc-400"
						:placeholder="ready ? t('copilot.placeholder') : t('copilot.placeholderOff')"
						:disabled="!ready"
						@keydown="onComposerKeydown"
					/>
					<button v-if="streaming" type="button" class="send-button" :title="`${t('copilot.stop')} (Esc)`" @click="copilot.stop()">
						<Square class="size-3" fill="currentColor" />
					</button>
					<button v-else type="button" class="send-button" :title="`${t('copilot.send')} (⏎)`" :disabled="!ready || !draft.trim()" @click="copilot.send()">
						<ArrowUp class="size-3.5" :stroke-width="2.5" />
					</button>
				</div>
				<p class="mt-1.5 flex items-center gap-1 px-1 text-[11px] text-zinc-400">
					<template v-if="configured && settings?.provider">
						<span class="truncate">{{ t(`settings.copilot.providers.${settings.provider}`) }} · {{ modelLabel }}</span>
						<button type="button" class="ml-auto shrink-0 hover:text-zinc-700" @click="openSettings('copilot')">{{ t('copilot.settings') }}</button>
					</template>
					<template v-else>{{ t('copilot.readOnlyNote') }}</template>
				</p>
			</footer>
		</div>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.header-button {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 disabled:hover:bg-transparent;
	}
	.send-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md bg-zinc-900 text-white hover:bg-zinc-800 disabled:bg-zinc-200 disabled:text-zinc-400;
	}
</style>
