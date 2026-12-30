<script setup lang="ts">
	import { Plus, RefreshCw } from 'lucide-vue-next';
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Connection } from '../../../shared/ipc';
	import type { SearchResourceGroup, SearchResourceItem } from '../../../shared/searchAdmin';
	import { useConfirm } from '../../composables/useConfirm';
	import { isProtected } from '../../composables/useEnvironments';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiJsonEditor from '../ui/UiJsonEditor.vue';

	/**
	 * The settings of one index, collection, core or database (see shared/searchAdmin): Meilisearch's
	 * index settings, Typesense's schema, synonyms and curation, Solr's fields, CouchDB's design
	 * documents, security, attachments and latest changes. A list on the left, the picked entry as JSON
	 * on the right, saved as a whole. Read-only connections only look.
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string }>();
	const { t, te } = useI18n();
	const { confirm } = useConfirm();

	const groups = shallowRef<SearchResourceGroup[]>([]);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	const busy = ref<boolean>(false);
	/** The picked entry: its group and id, null id for a new one. */
	const picked = ref<{ group: string; id: string | null } | null>(null);
	const text = ref<string>('');
	const readOnly = computed(() => !!props.connection.readOnly);

	const groupLabel = (id: string): string => (te(`searchPlatforms.groups.${id}`) ? t(`searchPlatforms.groups.${id}`) : id);
	const groupOf = (id: string | undefined): SearchResourceGroup | undefined => groups.value.find(g => g.id === id);
	const itemOf = (group: string, id: string | null): SearchResourceItem | undefined => (id === null ? undefined : groupOf(group)?.items.find(i => i.id === id));
	const current = computed(() => (picked.value ? itemOf(picked.value.group, picked.value.id) : undefined));
	const group = computed(() => groupOf(picked.value?.group));
	const writable = computed(() => !readOnly.value && !!group.value?.writable);
	const dirty = computed(() => (picked.value?.id === null ? true : !!current.value && text.value !== current.value.json));

	async function load(keep: boolean = true): Promise<void> {
		loading.value = true;
		try {
			const result = await window.api.connections.searchAdmin(props.connection.id, { op: 'resources', table: props.table });
			groups.value = result.op === 'resources' ? result.groups : [];
			error.value = '';
			const still = keep && picked.value && (picked.value.id === null || itemOf(picked.value.group, picked.value.id));
			if (!still) {
				const first = groups.value.find(g => g.items.length);
				pick(first ? { group: first.id, id: first.items[0].id } : null);
			} else if (picked.value?.id !== null && current.value) text.value = current.value.json;
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	watch(
		() => [props.connection.id, props.table],
		() => void load(false),
		{ immediate: true },
	);

	function pick(next: { group: string; id: string | null } | null): void {
		picked.value = next;
		text.value = next ? (next.id === null ? (groupOf(next.group)?.template ?? '{}') : (itemOf(next.group, next.id)?.json ?? '')) : '';
	}
	async function choose(next: { group: string; id: string | null }): Promise<void> {
		if (dirty.value && picked.value && writable.value) {
			const ok = await confirm({
				title: t('searchPlatforms.settings.discardTitle'),
				message: t('searchPlatforms.settings.discardMessage'),
				confirmLabel: t('searchPlatforms.settings.discard'),
				cancelLabel: t('searchPlatforms.settings.cancel'),
			});
			if (!ok) return;
		}
		pick(next);
	}

	/** Protected environments: the name is typed first. */
	const guard = (title: string, message: string, destructive: boolean): Promise<boolean> =>
		confirm({
			title,
			message,
			confirmLabel: destructive ? t('searchPlatforms.settings.delete') : t('searchPlatforms.settings.save'),
			cancelLabel: t('searchPlatforms.settings.cancel'),
			destructive,
			...(isProtected(props.connection) ? { typeToConfirm: props.connection.name, typeLabel: t('searchPlatforms.settings.typeName', { name: props.connection.name }) } : {}),
		});

	async function save(): Promise<void> {
		const p = picked.value;
		if (!p || !writable.value || busy.value) return;
		try {
			JSON.parse(text.value);
		} catch (err) {
			return showToast(t('searchPlatforms.settings.invalidJson', { detail: (err as Error).message }), 'error', 4000);
		}
		const name = p.id ?? t('searchPlatforms.settings.newEntry');
		if (isProtected(props.connection) && !(await guard(t('searchPlatforms.settings.saveTitle', { name }), t('searchPlatforms.settings.protected', { name: props.connection.name }), false))) return;
		busy.value = true;
		try {
			const result = await window.api.connections.searchAdmin(props.connection.id, { op: 'saveResource', table: props.table, group: p.group, id: p.id, json: text.value });
			showToast(result.op === 'done' && result.message ? result.message : t('searchPlatforms.settings.saved', { name }), 'success', result.op === 'done' && result.message ? 5000 : 2500);
			if (p.id === null) picked.value = null;
			await load(p.id !== null);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}

	async function remove(): Promise<void> {
		const p = picked.value;
		if (!p || p.id === null || readOnly.value || !group.value?.deletable || busy.value) return;
		const reset = group.value.deleteMeans === 'reset';
		const ok = await guard(t(reset ? 'searchPlatforms.settings.resetTitle' : 'searchPlatforms.settings.deleteTitle', { name: p.id }), t(reset ? 'searchPlatforms.settings.resetMessage' : 'searchPlatforms.settings.deleteMessage'), true);
		if (!ok) return;
		busy.value = true;
		try {
			await window.api.connections.searchAdmin(props.connection.id, { op: 'deleteResource', table: props.table, group: p.group, id: p.id });
			showToast(t(reset ? 'searchPlatforms.settings.resetDone' : 'searchPlatforms.settings.deleted', { name: p.id }), 'success', 2500);
			await load(reset);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}

	defineExpose({ refresh: () => load() });
</script>

<template>
	<div class="flex min-h-0 flex-1">
		<nav class="flex w-64 shrink-0 flex-col border-r border-zinc-200" :aria-label="t('searchPlatforms.settings.title')">
			<div class="flex h-8 shrink-0 items-center gap-1 border-b border-zinc-200 px-3 text-xs text-zinc-500">
				{{ t('searchPlatforms.settings.title') }}
				<button type="button" class="tool ml-auto" :title="t('searchPlatforms.refresh')" :disabled="loading" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
			</div>
			<p v-if="error" class="px-3 py-3 text-xs text-rose-700" data-selectable>{{ error }}</p>
			<div v-else class="min-h-0 flex-1 overflow-y-auto py-1">
				<section v-for="g in groups" :key="g.id" class="pb-2">
					<h3 class="flex h-7 items-center gap-1.5 px-3 text-[11px] font-medium text-zinc-500">
						{{ groupLabel(g.id) }}
						<span class="font-normal text-zinc-400 tabular-nums">{{ g.items.length }}</span>
						<button v-if="g.creatable && !readOnly" type="button" class="tool ml-auto !size-6" :title="t('searchPlatforms.settings.new', { group: groupLabel(g.id) })" @click="choose({ group: g.id, id: null })"
							><Plus class="size-3.5"
						/></button>
					</h3>
					<p v-if="g.error" class="px-3 pb-1 text-[11px] text-zinc-400" data-selectable>{{ g.error }}</p>
					<ul>
						<li v-if="picked?.group === g.id && picked.id === null">
							<span class="flex h-7 items-center bg-zinc-100 px-3 text-xs text-zinc-900 italic">{{ t('searchPlatforms.settings.newEntry') }}</span>
						</li>
						<li v-for="item in g.items" :key="item.id">
							<button
								type="button"
								class="flex h-7 w-full min-w-0 items-center gap-2 px-3 text-left text-xs hover:bg-zinc-50"
								:class="picked?.group === g.id && picked.id === item.id ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700'"
								:title="item.summary || item.id"
								@click="choose({ group: g.id, id: item.id })"
							>
								<span class="shrink-0 truncate font-mono">{{ item.id }}</span>
								<span v-if="item.summary" class="ml-auto min-w-0 truncate text-[11px] text-zinc-400">{{ item.summary }}</span>
							</button>
						</li>
						<li v-if="!g.items.length && !g.error && !(picked?.group === g.id && picked.id === null)" class="flex h-7 items-center px-3 text-[11px] text-zinc-400">{{ t('searchPlatforms.settings.none') }}</li>
					</ul>
				</section>
			</div>
		</nav>
		<div class="flex min-w-0 flex-1 flex-col">
			<template v-if="picked">
				<div class="flex h-8 shrink-0 items-center gap-2 border-b border-zinc-200 px-3 text-xs">
					<span class="text-zinc-500">{{ groupLabel(picked.group) }}</span>
					<span class="truncate font-mono text-zinc-900">{{ picked.id ?? t('searchPlatforms.settings.newEntry') }}</span>
					<span v-if="readOnly" class="text-[11px] text-zinc-400">{{ t('searchPlatforms.settings.readOnly') }}</span>
					<span v-else-if="!group?.writable" class="text-[11px] text-zinc-400">{{ t('searchPlatforms.settings.viewOnly') }}</span>
					<span class="ml-auto" />
					<button v-if="group?.deletable && picked.id !== null && !readOnly" type="button" class="btn-secondary !h-6 !text-xs" :disabled="busy" @click="remove">{{
						t(group.deleteMeans === 'reset' ? 'searchPlatforms.settings.reset' : 'searchPlatforms.settings.delete')
					}}</button>
					<button v-if="writable" type="button" class="btn-primary !h-6 !text-xs" :disabled="busy || !dirty" @click="save">{{ t('searchPlatforms.settings.save') }}</button>
				</div>
				<div class="min-h-0 flex-1 overflow-auto p-3">
					<UiJsonEditor :key="`${picked.group}/${picked.id}`" v-model="text" variant="field" />
				</div>
			</template>
			<p v-else-if="!loading && !error" class="m-auto text-xs text-zinc-400">{{ t('searchPlatforms.settings.pick') }}</p>
		</div>
	</div>
</template>
