<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, FileCode, LoaderCircle, RefreshCw, SquareTerminal } from 'lucide-vue-next';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useExplorer } from '../../composables/useExplorer';
	import { cleanError } from '../query/useStatementRunner';
	import { readDefinition, type DefinitionLanguage } from './objectDefinition';
	import { hasQueries } from '../../../shared/platforms';
	import type { Connection, ObjectKind } from '../../../shared/ipc';

	/** A function's, sequence's, type's or trigger's definition as a tab, with copy and "open in console". */
	const props = defineProps<{ connection: Connection; schema: string; kind: ObjectKind; name: string; detail?: string }>();
	const { t, te } = useI18n();
	const docs = useQueryDocs();
	const { selectConnection, statusOf } = useExplorer();

	const text = ref<string | null>(null);
	const language = ref<DefinitionLanguage>('sql');
	/** RabbitMQ has no console to open a definition in. */
	const hasConsole = computed(() => hasQueries(props.connection.engine));
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	const live = computed(() => statusOf(props.connection.id) === 'connected');
	const kindLabel = computed(() => (te(`explorer.definition.kind.${props.kind}`) ? t(`explorer.definition.kind.${props.kind}`) : props.kind));

	async function load(): Promise<void> {
		if (!live.value || loading.value) return;
		loading.value = true;
		error.value = '';
		try {
			const found = await readDefinition(props.connection.id, { engine: props.connection.engine, schema: props.schema, kind: props.kind, name: props.name, detail: props.detail });
			text.value = found?.text ?? null;
			language.value = found?.language ?? 'sql';
			if (!text.value) error.value = t('explorer.definition.empty');
		} catch (err) {
			text.value = null;
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	// Loads once the connection is up (a restored tab connects when it is opened).
	watch(live, now => now && !text.value && void load(), { immediate: true });

	async function toConsole(): Promise<void> {
		if (text.value) await docs.newConsole(props.connection.id, props.name, `${text.value}\n`, props.schema || undefined);
	}
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3">
			<FileCode class="mr-1 size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<template v-if="schema">
					<span class="text-zinc-300">/</span>
					<span class="truncate">{{ schema }}</span>
				</template>
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ name }}</span>
				<span class="shrink-0 text-xs text-zinc-400">{{ kindLabel }}</span>
			</p>
			<span class="ml-auto" />
			<button type="button" class="tool" :title="t('explorer.definition.copy')" :disabled="!text" @click="text && copyToClipboard(text, t('explorer.definition.copied'))"><ClipboardCopy class="size-4" /></button>
			<button type="button" class="tool" :title="t('data.refresh')" :disabled="!live || loading" @click="load"><RefreshCw class="size-4" :class="{ 'animate-spin': loading }" /></button>
			<button v-if="hasConsole" type="button" class="btn-secondary ml-1 h-7 px-2.5 text-xs" :disabled="!text" @click="toConsole">
				<SquareTerminal class="size-3.5" />
				{{ t('explorer.definition.toConsole') }}
			</button>
		</div>
		<div class="min-h-0 flex-1">
			<div v-if="loading && !text" class="flex h-24 items-center justify-center gap-2 text-zinc-400">
				<LoaderCircle class="size-4 animate-spin" />
				{{ t('explorer.loading') }}
			</div>
			<p v-else-if="error" class="field-error p-4" data-selectable>{{ error }}</p>
			<p v-else-if="!live && !text" class="p-4 text-zinc-500">{{ t('explorer.definition.connectFirst') }}</p>
			<UiCodeView v-else-if="text" :text="text" :language="language" :engine="connection.engine" />
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md transition-colors text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
