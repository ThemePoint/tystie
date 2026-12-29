<script setup lang="ts">
	import { computed, nextTick, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, LayoutDashboard, LoaderCircle, Pencil, Search, Trash2 } from 'lucide-vue-next';
	import type { CopilotChatSummary } from '../../../shared/copilot';
	import { PLATFORM_IDS, type PlatformId } from '../../../shared/platforms';
	import { useCopilot } from '../../composables/useCopilot';
	import EngineBadge from '../ui/EngineBadge.vue';

	/** The conversations, in place of the chat inside the copilot panel: search, rename, delete. */
	const { t, locale } = useI18n();
	const copilot = useCopilot();
	const { chats, chatId } = copilot;

	/** Back to the chat (picking one does the same). */
	const emit = defineEmits<{ close: [] }>();
	const query = ref<string>('');
	const searchInput = ref<HTMLInputElement | null>(null);
	const now = ref<number>(Date.now());
	onMounted(() => {
		void copilot.refreshChats();
		void nextTick(() => searchInput.value?.focus());
	});
	function close(): void {
		editing.value = null;
		emit('close');
	}

	const contextOf = (chat: CopilotChatSummary): string => {
		const c = chat.context;
		const what = c.table || c.object;
		if (c.tab === 'board' && c.object) return t('copilot.chats.inView', { name: c.object });
		if (!c.connectionName) return t('copilot.chats.noContext');
		return what ? `${c.connectionName} · ${what}` : c.connectionName;
	};
	const engineOf = (chat: CopilotChatSummary): PlatformId | null => {
		const engine = chat.context.engine;
		return engine && (PLATFORM_IDS as readonly string[]).includes(engine) ? engine : null;
	};

	const shown = computed(() => {
		const q = query.value.trim().toLowerCase();
		if (!q) return chats.value;
		return chats.value.filter(c => c.title.toLowerCase().includes(q) || contextOf(c).toLowerCase().includes(q));
	});

	function ago(iso: string): string {
		const seconds = Math.round((new Date(iso).getTime() - now.value) / 1000);
		const rtf = new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto', style: 'short' });
		const abs = Math.abs(seconds);
		if (abs < 60) return t('copilot.chats.justNow');
		if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
		if (abs < 86_400) return rtf.format(Math.round(seconds / 3600), 'hour');
		if (abs < 7 * 86_400) return rtf.format(Math.round(seconds / 86_400), 'day');
		return new Date(iso).toLocaleDateString(locale.value, { day: 'numeric', month: 'short', year: abs > 300 * 86_400 ? 'numeric' : undefined });
	}

	function pick(chat: CopilotChatSummary): void {
		if (editing.value) return;
		void copilot.openChat(chat.id);
		close();
	}

	/** Today, yesterday, this week, earlier: like the chat lists people know. */
	const groups = computed(() => {
		const start = new Date(now.value);
		start.setHours(0, 0, 0, 0);
		const day = 86_400_000;
		const bucket = (iso: string): 'today' | 'yesterday' | 'week' | 'older' => {
			const time = new Date(iso).getTime();
			return time >= start.getTime() ? 'today' : time >= start.getTime() - day ? 'yesterday' : time >= start.getTime() - 6 * day ? 'week' : 'older';
		};
		const order = ['today', 'yesterday', 'week', 'older'] as const;
		return order.map(key => ({ key, chats: shown.value.filter(c => bucket(c.updatedAt) === key) })).filter(g => g.chats.length);
	});

	// ---- rename in place ----
	const editing = ref<string | null>(null);
	const title = ref<string>('');
	const titleInput = ref<HTMLInputElement | null>(null);
	const setTitleInput = (el: unknown): void => void (titleInput.value = (el as HTMLInputElement | null) ?? null);
	function startRename(chat: CopilotChatSummary): void {
		editing.value = chat.id;
		title.value = chat.title;
		void nextTick(() => titleInput.value?.select());
	}
	async function commitRename(): Promise<void> {
		const id = editing.value;
		editing.value = null;
		const chat = chats.value.find(c => c.id === id);
		if (!id || !chat || !title.value.trim() || title.value.trim() === chat.title) return;
		await copilot.renameChat(id, title.value);
	}
	function onEscape(): void {
		if (editing.value) editing.value = null;
		else close();
	}
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col" @keydown.esc.stop="onEscape">
		<div class="flex shrink-0 items-center gap-2 px-3 pt-3 pb-2">
			<button type="button" class="row-button size-7" :title="t('copilot.chats.back')" @click="close"><ArrowLeft class="size-4" /></button>
			<div class="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border border-zinc-200 px-2.5 focus-within:border-zinc-400">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input ref="searchInput" v-model="query" type="search" class="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" :placeholder="t('copilot.chats.search')" />
			</div>
		</div>
		<div class="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
			<p v-if="!chats.length" class="px-2 py-3 text-zinc-500">{{ t('copilot.chats.empty') }}</p>
			<p v-else-if="!shown.length" class="px-2 py-3 text-zinc-500">{{ t('copilot.chats.noMatch') }}</p>
			<section v-for="group in groups" :key="group.key" class="mt-2 first:mt-0">
				<h3 class="px-2 pt-1 pb-1 text-xs font-medium text-zinc-400">{{ t(`copilot.chats.groups.${group.key}`) }}</h3>
				<div
					v-for="chat in group.chats"
					:key="chat.id"
					class="group flex w-full cursor-pointer items-center gap-1 rounded-lg py-1.5 pr-1 pl-2 hover:bg-zinc-100"
					:class="chat.id === chatId ? 'bg-zinc-100' : ''"
					role="button"
					tabindex="0"
					@click="pick(chat)"
					@keydown.enter.self="pick(chat)"
				>
					<div class="min-w-0 flex-1">
						<input
							v-if="editing === chat.id"
							:ref="setTitleInput"
							v-model="title"
							class="h-6 w-full rounded border border-zinc-300 px-1.5 outline-none focus:border-zinc-500"
							maxlength="80"
							@click.stop
							@keydown.enter.prevent="commitRename"
							@blur="commitRename"
						/>
						<div v-else class="flex items-center gap-1.5">
							<span class="truncate" :class="chat.id === chatId ? 'font-medium' : ''">{{ chat.title }}</span>
							<LoaderCircle v-if="chat.streaming" class="size-3 shrink-0 animate-spin text-zinc-400" :aria-label="t('copilot.chats.answering')" />
						</div>
						<div class="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500">
							<LayoutDashboard v-if="chat.context.tab === 'board'" class="size-3 shrink-0" />
							<EngineBadge v-else-if="engineOf(chat)" :engine="engineOf(chat)!" class="scale-75" />
							<span class="truncate">{{ contextOf(chat) }}</span>
							<span class="ml-auto shrink-0 tabular-nums">{{ ago(chat.updatedAt) }}</span>
						</div>
					</div>
					<div v-if="editing !== chat.id" class="flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
						<button type="button" class="row-button" :title="t('copilot.chats.rename')" @click.stop="startRename(chat)"><Pencil class="size-3.5" /></button>
						<button type="button" class="row-button hover:text-red-600" :title="t('copilot.chats.delete')" @click.stop="copilot.deleteChat(chat.id)"><Trash2 class="size-3.5" /></button>
					</div>
				</div>
			</section>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.row-button {
		@apply grid size-6 place-items-center rounded-md text-zinc-500 hover:bg-zinc-200;
	}
</style>
