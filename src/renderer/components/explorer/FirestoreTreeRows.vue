<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Braces, ChevronsDown, FileText } from 'lucide-vue-next';
	import type { DocChildren } from '../../../shared/documents';
	import { FIRESTORE_ID } from '../../../shared/firestoreQuery';
	import { isSameTable } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import { cleanError } from '../query/useStatementRunner';
	import { openTableFiltered } from '../data/tableLinks';
	import TreeRow from './TreeRow.vue';

	/**
	 * Firestore's levels below a collection, read when opened: a collection's documents (a page at a
	 * time), a document's subcollections, and so on. A collection opens as a table (its path is the
	 * table's name), a document opens its collection filtered to it.
	 */
	const props = defineProps<{ connectionId: string; schema: string; path: string; kind: 'collection' | 'document'; live: boolean }>();
	const emit = defineEmits<{ connect: []; contextmenu: [event: MouseEvent, table: string] }>();
	const { t } = useI18n();
	const { isExpanded, toggle, selectTable, selectedTable } = useExplorer();

	/** Documents read per page. */
	const PAGE = 50;
	const key = computed(() => `fs:${props.connectionId}:${props.schema}:${props.path}`);
	const expanded = computed(() => isExpanded(key.value));
	const label = computed(() => props.path.split('/').pop() ?? props.path);
	const parent = computed(() => props.path.split('/').slice(0, -1).join('/'));
	const selected = computed(() => props.kind === 'collection' && isSameTable(selectedTable.value, props.connectionId, props.schema, props.path));

	const documents = ref<string[]>([]);
	const collections = ref<string[]>([]);
	const more = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const loaded = ref<boolean>(false);
	const error = ref<string>('');

	async function load(after?: string): Promise<void> {
		loading.value = true;
		try {
			const r = (await window.api.connections.documents(props.connectionId, { op: 'children', schema: props.schema, table: props.path, limit: PAGE, ...(after ? { after } : {}) })) as DocChildren | null;
			documents.value = after ? [...documents.value, ...(r?.documents ?? [])] : (r?.documents ?? []);
			collections.value = r?.collections ?? [];
			more.value = !!r?.more;
			loaded.value = true;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	// Read when opened (again: a fresh read), once the connection is live.
	watch(
		() => expanded.value && props.live,
		open => {
			if (open) void load();
		},
		{ immediate: true },
	);

	function onToggle(): void {
		toggle(key.value);
		if (isExpanded(key.value) && !props.live) emit('connect');
	}
	function onSelect(): void {
		if (props.kind === 'collection') selectTable({ connectionId: props.connectionId, schema: props.schema, table: props.path });
		else openTableFiltered(props.connectionId, props.schema, parent.value, `${FIRESTORE_ID} = '${label.value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
		if (!props.live) emit('connect');
	}
	const childPath = (name: string): string => `${props.path}/${name}`;
</script>

<template>
	<TreeRow
		:label="label"
		:icon="kind === 'collection' ? Braces : FileText"
		:muted="!live"
		:selected="selected"
		expandable
		split
		:expanded="expanded"
		@select="onSelect"
		@toggle="onToggle"
		@contextmenu="emit('contextmenu', $event, kind === 'collection' ? path : parent)"
	>
		<template v-if="kind === 'collection'">
			<FirestoreTreeRows
				v-for="doc in documents"
				:key="doc"
				:connection-id="connectionId"
				:schema="schema"
				:path="childPath(doc)"
				kind="document"
				:live="live"
				@connect="emit('connect')"
				@contextmenu="(event, table) => emit('contextmenu', event, table)"
			/>
			<TreeRow v-if="more" :label="t(loading ? 'docStores.tree.loading' : 'docStores.tree.loadMore')" :icon="ChevronsDown" inset :muted="true" @select="!loading && load(documents.at(-1))" />
			<p v-if="loaded && !documents.length && !error" class="px-2 py-1.5 text-xs text-zinc-400">{{ t('docStores.tree.empty') }}</p>
		</template>
		<template v-else>
			<FirestoreTreeRows
				v-for="sub in collections"
				:key="sub"
				:connection-id="connectionId"
				:schema="schema"
				:path="childPath(sub)"
				kind="collection"
				:live="live"
				@connect="emit('connect')"
				@contextmenu="(event, table) => emit('contextmenu', event, table)"
			/>
			<p v-if="loaded && !collections.length && !error" class="px-2 py-1.5 text-xs text-zinc-400">{{ t('docStores.tree.noSubcollections') }}</p>
		</template>
		<p v-if="!loaded && loading" class="px-2 py-1.5 text-xs text-zinc-400">{{ t('docStores.tree.loading') }}</p>
		<p v-if="error" class="px-2 py-1.5 text-xs text-danger" data-selectable>{{ error }}</p>
	</TreeRow>
</template>
