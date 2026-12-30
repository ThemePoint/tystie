<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Boxes, Building2, FolderTree } from 'lucide-vue-next';
	import type { SchemaInfo } from '../../../shared/ipc';
	import { KV_SCOPE_LEVELS, kvScopeOf } from '../../../shared/kvStore';
	import { useExplorer } from '../../composables/useExplorer';
	import TreeRow from './TreeRow.vue';

	/**
	 * Consul with several datacenters (Enterprise: admin partitions, namespaces): a level per kind above
	 * each scope's Keys node, Datacenter → Partition → Namespace. Levels the server has only one of are
	 * not in the schema names and so not shown. Every other connection: the slot for each schema, as is.
	 */
	const props = withDefaults(defineProps<{ schemas: SchemaInfo[]; connectionId: string; muted: boolean; level?: number; path?: string }>(), { level: 0, path: '' });
	defineSlots<{ default(props: { schema: SchemaInfo }): unknown }>();
	const { t } = useI18n();
	const { isExpanded, toggle } = useExplorer();

	const ICONS = { dc: Building2, partition: Boxes, ns: FolderTree };
	/** The next level any schema has, from `level` on, or none. */
	const next = computed(() => KV_SCOPE_LEVELS.slice(props.level).find(l => props.schemas.some(s => kvScopeOf(s.name)?.[l])));
	const groups = computed(() => {
		const level = next.value;
		if (!level) return [];
		const out = new Map<string, SchemaInfo[]>();
		for (const s of props.schemas) {
			const value = kvScopeOf(s.name)?.[level] ?? '';
			(out.get(value) ?? out.set(value, []).get(value)!).push(s);
		}
		return [...out].sort(([a], [b]) => a.localeCompare(b)).map(([value, schemas]) => ({ value, schemas, key: `s:${props.connectionId}:scope:${props.path}/${level}=${value}` }));
	});
	const total = (schemas: SchemaInfo[]): number => schemas.reduce((sum, s) => sum + (s.tables.find(x => x.name === '*')?.rowEstimate ?? 0), 0);
</script>

<template>
	<template v-if="next">
		<TreeRow v-for="g in groups" :key="g.key" :label="g.value" :title="t(`kvstore.scope.${next}`)" :icon="ICONS[next]" :count="total(g.schemas)" :muted="muted" expandable :expanded="isExpanded(g.key)" @select="toggle(g.key)">
			<KvScopeRows v-slot="{ schema }" :schemas="g.schemas" :connection-id="connectionId" :muted="muted" :level="KV_SCOPE_LEVELS.indexOf(next) + 1" :path="`${path}/${next}=${g.value}`">
				<slot :schema="schema" />
			</KvScopeRows>
		</TreeRow>
	</template>
	<template v-else>
		<template v-for="schema in schemas" :key="schema.name">
			<slot :schema="schema" />
		</template>
	</template>
</template>
