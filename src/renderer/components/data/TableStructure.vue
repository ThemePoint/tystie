<script setup lang="ts">
	import { computed, ref, type Component } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowRight, ArrowUpRight, ClipboardCopy, Columns3, PencilRuler, Database, FileCode, KeyRound, Link2, ListTree, Search, ShieldCheck, SquareTerminal, Zap } from 'lucide-vue-next';
	import type { ColumnInfo, ForeignKeyRef, TableConstraint, TableDetails, TableIndex, TableShape } from '../../../shared/ipc';
	import type { PlatformId } from '../../../shared/platforms';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { dialectOf, isSqlPlatform, hasQueries } from '../../../shared/platforms';
	import { copyToClipboard } from '../../composables/useClipboard';

	/**
	 * A table's structure in sections (columns, indexes, relations, constraints, triggers, DDL), one at
	 * a time, each with its count; like a schema browser, not a long page to scroll through.
	 */
	/**
	 * `edit`: the structure editor's button, shown when set. `disabled` says why it can not be used,
	 * `sections` where it appears (default: columns and indexes) with their own label, if any.
	 */
	const props = defineProps<{
		schema: string;
		engine: PlatformId;
		shape: TableShape | null;
		details: TableDetails | null;
		error?: string;
		loading?: boolean;
		edit?: { disabled?: string; sections?: Partial<Record<'columns' | 'indexes' | 'constraints', string>> };
	}>();
	const emit = defineEmits<{ openTable: [key: ForeignKeyRef]; openConsole: [sql: string]; editStructure: [section: string] }>();
	const editLabel = computed(() => {
		const sections = props.edit?.sections ?? { columns: '', indexes: '' };
		return section.value in sections ? sections[section.value as keyof typeof sections] || t('tableDesign.edit') : null;
	});
	const { t } = useI18n();

	type Section = 'columns' | 'indexes' | 'relations' | 'constraints' | 'triggers' | 'ddl';
	const section = ref<Section>('columns');
	const sections = computed<{ id: Section; icon: Component; count?: number }[]>(() => [
		{ id: 'columns', icon: Columns3, count: props.shape?.columns.length },
		{ id: 'indexes', icon: ListTree, count: props.details?.indexes.length },
		{ id: 'relations', icon: Link2, count: props.details ? props.details.foreignKeys.length + props.details.referencedBy.length : undefined },
		{ id: 'constraints', icon: ShieldCheck, count: props.details?.constraints.length },
		{ id: 'triggers', icon: Zap, count: props.details?.triggers.length },
		{ id: 'ddl', icon: FileCode },
	]);

	// ---- columns ----
	const query = ref<string>('');
	const columns = computed(() => {
		const all = props.shape?.columns ?? [];
		const needle = query.value.trim().toLowerCase();
		return needle ? all.filter(c => c.name.toLowerCase().includes(needle) || c.type.toLowerCase().includes(needle)) : all;
	});
	const position = (column: ColumnInfo): number => (props.shape?.columns.indexOf(column) ?? 0) + 1;
	const isPrimary = (name: string): boolean => !!props.shape?.primaryKey.includes(name);
	const fkOf = (name: string): ForeignKeyRef | undefined => props.details?.foreignKeys.find(k => k.columns.includes(name));
	/** Other schemas are named; the table's own schema is implied. */
	const label = (key: ForeignKeyRef): string => (key.schema && key.schema !== props.schema ? `${key.schema}.${key.table}` : key.table);

	// ---- badges ----
	const indexKind = (index: TableIndex): 'primary' | 'unique' | 'index' => (index.primary ? 'primary' : index.unique ? 'unique' : 'index');
	const BADGE: Record<string, string> = {
		primary: 'bg-amber-50 text-amber-700 ring-amber-200/70',
		unique: 'bg-zinc-100 text-zinc-800 ring-zinc-300',
		index: 'bg-zinc-50 text-zinc-500 ring-zinc-200',
		foreign: 'bg-zinc-100 text-zinc-700 ring-zinc-200',
		check: 'bg-white text-zinc-600 ring-zinc-300',
	};
	const constraintBadge = (c: TableConstraint): string => BADGE[c.type] ?? BADGE.index;
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<p v-if="error" class="px-4 py-3 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<p v-else-if="loading && !details && !shape" class="px-4 py-3 text-zinc-400">{{ t('data.loading') }}</p>
		<template v-else>
			<!-- Sections with their counts; a search for columns on the right. -->
			<!-- Same height as the WHERE / ORDER BY bar of the data and JSON views, so switching does not jump. -->
			<nav class="flex h-9 shrink-0 items-center gap-1 border-b border-zinc-200 px-3">
				<button
					v-for="s in sections"
					:key="s.id"
					type="button"
					class="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors"
					:class="section === s.id ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-500 hover:bg-zinc-50 hover:text-zinc-800'"
					:aria-current="section === s.id ? 'page' : undefined"
					@click="section = s.id"
				>
					<component :is="s.icon" class="size-3.5" :class="section === s.id ? 'text-zinc-700' : 'text-zinc-400'" />
					{{ t(`structure.sections.${s.id}`) }}
					<span v-if="s.count !== undefined" class="rounded px-1 text-[11px] text-zinc-400 tabular-nums" :class="{ 'bg-white': section === s.id }">{{ s.count }}</span>
				</button>
				<label v-if="section === 'columns'" class="ml-auto flex h-7 w-56 items-center gap-2 rounded-md border border-zinc-200 px-2.5 text-xs focus-within:border-zinc-400">
					<Search class="size-3.5 shrink-0 text-zinc-400" />
					<input v-model="query" class="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" :placeholder="t('structure.filterColumns')" spellcheck="false" />
				</label>
				<button v-if="edit && editLabel" type="button" class="action" :class="{ 'ml-auto': section !== 'columns' }" :disabled="!!edit.disabled" :title="edit.disabled" @click="emit('editStructure', section)">
					<PencilRuler class="size-3.5" /> {{ editLabel }}
				</button>
				<span v-else-if="section === 'ddl' && details" class="ml-auto flex gap-1">
					<button type="button" class="action" @click="copyToClipboard(details.ddl)"><ClipboardCopy class="size-3.5" /> {{ t('structure.copy') }}</button>
					<button v-if="hasQueries(engine)" type="button" class="action" @click="emit('openConsole', details.ddl)"><SquareTerminal class="size-3.5" /> {{ t('structure.toConsole') }}</button>
				</span>
			</nav>

			<!-- DDL fills the page; the other sections scroll. -->
			<div v-if="section === 'ddl'" class="min-h-0 flex-1">
				<UiCodeView
					v-if="details"
					:text="details.ddl"
					:language="
						dialectOf(engine) === 'dynamodb' || dialectOf(engine) === 'opensearch' || dialectOf(engine) === 'vector'
							? 'json'
							: dialectOf(engine) === 'rest'
								? 'text'
								: isSqlPlatform(engine)
									? 'sql'
									: dialectOf(engine) === 'redis'
										? 'text'
										: 'javascript'
					"
					:engine="engine"
				/>
				<p v-else class="empty">{{ t('data.loading') }}</p>
			</div>

			<div v-else class="min-h-0 flex-1 overflow-auto" data-selectable>
				<!-- ---- columns ---- -->
				<table v-if="section === 'columns'" class="grid-table">
					<thead>
						<tr>
							<th class="w-12 text-right">#</th>
							<th>{{ t('structure.name') }}</th>
							<th>{{ t('structure.type') }}</th>
							<th>{{ t('structure.nullable') }}</th>
							<th>{{ t('structure.default') }}</th>
							<th>{{ t('structure.references') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="column in columns" :key="column.name">
							<td class="text-right font-mono text-[11px] text-zinc-300 tabular-nums">{{ position(column) }}</td>
							<td>
								<span class="flex items-center gap-2">
									<KeyRound v-if="isPrimary(column.name)" class="size-3.5 shrink-0 text-amber-500" :aria-label="t('structure.primary')" />
									<Link2 v-else-if="fkOf(column.name)" class="size-3.5 shrink-0 text-zinc-400" />
									<span v-else class="size-3.5 shrink-0" />
									<span class="font-medium text-zinc-900">{{ column.name }}</span>
								</span>
							</td>
							<td>
								<span class="font-mono text-xs text-zinc-600">{{ column.type }}</span>
								<span v-if="column.options?.length" class="ml-2 inline-flex flex-wrap gap-1 align-middle">
									<span v-for="option in column.options.slice(0, 4)" :key="option" class="chip">{{ option }}</span>
									<span v-if="column.options.length > 4" class="text-[11px] text-zinc-400" :title="column.options.join(', ')">+{{ column.options.length - 4 }}</span>
								</span>
							</td>
							<td>
								<span v-if="column.nullable" class="font-mono text-[11px] text-zinc-400">NULL</span>
								<span v-else class="font-mono text-[11px] font-medium text-zinc-700">NOT NULL</span>
							</td>
							<td>
								<span v-if="column.generated" class="badge bg-zinc-100 text-zinc-700 ring-zinc-300">{{ t('structure.generated') }}</span>
								<span v-else-if="column.hasDefault" class="badge bg-zinc-50 text-zinc-600 ring-zinc-200">{{ t('structure.hasDefault') }}</span>
							</td>
							<td>
								<button v-if="fkOf(column.name)" type="button" class="link" @click="emit('openTable', fkOf(column.name)!)">
									{{ label(fkOf(column.name)!) }}<span class="text-zinc-400">.{{ fkOf(column.name)!.otherColumns.join(', ') }}</span>
									<ArrowUpRight class="size-3 text-zinc-400" />
								</button>
							</td>
						</tr>
						<tr v-if="!columns.length">
							<td colspan="6" class="empty">{{ query ? t('structure.noMatches') : t('structure.none') }}</td>
						</tr>
					</tbody>
				</table>

				<template v-else-if="!details">
					<p class="empty">{{ t('data.loading') }}</p>
				</template>

				<!-- ---- indexes ---- -->
				<table v-else-if="section === 'indexes'" class="grid-table">
					<thead>
						<tr>
							<th>{{ t('structure.name') }}</th>
							<th class="w-28">{{ t('structure.kind') }}</th>
							<th>{{ t('structure.sections.columns') }}</th>
							<th>{{ t('structure.definition') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="index in details.indexes" :key="index.name">
							<td class="font-medium text-zinc-900">{{ index.name }}</td>
							<td>
								<span class="badge" :class="BADGE[indexKind(index)]">{{ t(`structure.badge.${indexKind(index)}`) }}</span>
							</td>
							<td>
								<span class="inline-flex flex-wrap gap-1">
									<span v-for="column in index.columns" :key="column" class="chip">{{ column }}</span>
								</span>
							</td>
							<td class="max-w-0 truncate font-mono text-[11px] text-zinc-400" :title="index.definition">{{ index.definition }}</td>
						</tr>
						<tr v-if="!details.indexes.length">
							<td colspan="4" class="empty">{{ t('structure.none') }}</td>
						</tr>
					</tbody>
				</table>

				<!-- ---- relations: outgoing and incoming keys ---- -->
				<div v-else-if="section === 'relations'" class="flex flex-col gap-6 px-4 py-4">
					<section
						v-for="group in [
							{ id: 'outgoing', keys: details.foreignKeys },
							{ id: 'incoming', keys: details.referencedBy },
						]"
						:key="group.id"
					>
						<h4 class="mb-2 flex items-center gap-2 text-xs font-medium text-zinc-500">
							{{ t(`structure.${group.id}`) }} <span class="text-zinc-400 tabular-nums">{{ group.keys.length }}</span>
						</h4>
						<p v-if="!group.keys.length" class="text-xs text-zinc-400">{{ t('structure.none') }}</p>
						<ul v-else class="overflow-hidden rounded-lg border border-zinc-200">
							<li v-for="key in group.keys" :key="`${key.schema}.${key.table}.${key.name}`" class="flex h-10 items-center gap-3 border-t border-zinc-100 px-3 first:border-t-0 hover:bg-zinc-50">
								<!-- Always read as „this table's columns → the other table's columns“, or the reverse for incoming keys. -->
								<template v-if="group.id === 'outgoing'">
									<span class="font-mono text-xs text-zinc-700">{{ key.columns.join(', ') }}</span>
									<ArrowRight class="size-3.5 shrink-0 text-zinc-300" />
									<Database class="size-3.5 shrink-0 text-zinc-400" />
									<span class="font-medium text-zinc-900">{{ label(key) }}</span>
									<span class="font-mono text-xs text-zinc-500">({{ key.otherColumns.join(', ') }})</span>
								</template>
								<template v-else>
									<Database class="size-3.5 shrink-0 text-zinc-400" />
									<span class="font-medium text-zinc-900">{{ label(key) }}</span>
									<span class="font-mono text-xs text-zinc-500">({{ key.otherColumns.join(', ') }})</span>
									<ArrowRight class="size-3.5 shrink-0 text-zinc-300" />
									<span class="font-mono text-xs text-zinc-700">{{ key.columns.join(', ') }}</span>
								</template>
								<span class="ml-auto truncate font-mono text-[11px] text-zinc-400">{{ key.name }}</span>
								<button type="button" class="action shrink-0" @click="emit('openTable', key)">{{ t('structure.open') }} <ArrowUpRight class="size-3" /></button>
							</li>
						</ul>
					</section>
				</div>

				<!-- ---- constraints ---- -->
				<table v-else-if="section === 'constraints'" class="grid-table">
					<thead>
						<tr>
							<th>{{ t('structure.name') }}</th>
							<th class="w-32">{{ t('structure.kind') }}</th>
							<th>{{ t('structure.definition') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="c in details.constraints" :key="`${c.type}.${c.name}`">
							<td class="font-medium text-zinc-900">{{ c.name }}</td>
							<td>
								<span class="badge" :class="constraintBadge(c)">{{ t(`structure.badge.${c.type}`) }}</span>
							</td>
							<td class="font-mono text-xs break-all text-zinc-600">{{ c.definition }}</td>
						</tr>
						<tr v-if="!details.constraints.length">
							<td colspan="3" class="empty">{{ t('structure.none') }}</td>
						</tr>
					</tbody>
				</table>

				<!-- ---- triggers ---- -->
				<div v-else-if="section === 'triggers'" class="flex flex-col gap-3 px-4 py-4">
					<p v-if="!details.triggers.length" class="text-xs text-zinc-400">{{ t('structure.none') }}</p>
					<article v-for="trigger in details.triggers" :key="trigger.name" class="overflow-hidden rounded-lg border border-zinc-200">
						<header class="flex h-9 items-center gap-2 border-b border-zinc-100 bg-zinc-50/60 px-3">
							<Zap class="size-3.5 text-zinc-400" />
							<span class="font-medium text-zinc-900">{{ trigger.name }}</span>
							<span v-if="trigger.timing" class="badge bg-white text-zinc-600 ring-zinc-200">{{ trigger.timing }}</span>
							<span v-if="trigger.events" class="badge bg-white text-zinc-600 ring-zinc-200">{{ trigger.events }}</span>
						</header>
						<pre class="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-700">{{ trigger.definition }}</pre>
					</article>
				</div>
			</div>
		</template>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* Tables in the look of the result grid: sticky header, thin row lines, hover. */
	.grid-table {
		@apply w-full border-separate border-spacing-0 text-[13px];
	}
	.grid-table th {
		@apply sticky top-0 z-10 h-8 border-b border-zinc-200 bg-white px-3 text-left text-[11px] font-medium whitespace-nowrap text-zinc-400;
	}
	.grid-table td {
		@apply h-9 border-b border-zinc-900/[0.05] px-3 align-middle;
	}
	.grid-table tbody tr:hover td {
		@apply bg-zinc-50;
	}
	.badge {
		@apply inline-flex h-5 items-center rounded px-1.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset;
	}
	.chip {
		@apply inline-flex h-5 items-center rounded bg-zinc-100 px-1.5 font-mono text-[11px] text-zinc-600;
	}
	.link {
		@apply inline-flex items-center gap-1 text-[13px] text-zinc-700 hover:text-zinc-950 hover:underline hover:decoration-zinc-300 hover:underline-offset-2;
	}
	.action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-normal text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40 disabled:hover:bg-transparent;
	}
	.empty {
		@apply px-4 py-6 text-center text-xs text-zinc-400;
	}
</style>
