<script setup lang="ts">
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, CircleCheck, GitFork, Info, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { dialectOf } from '../../../shared/platforms';
	import { supportsCascade, type CascadeGroup, type CascadePlan, type CascadeRequest, type DeleteChoice, type FkAction, type RowKey } from '../../../shared/rowCascade';
	import { useExplorer } from '../../composables/useExplorer';
	import { isProtected } from '../../composables/useEnvironments';
	import { useWriteSafety } from '../../composables/useWriteSafety';
	import { cascadeKind, cascadeRan, cascadeTarget } from '../../composables/useRowCascade';
	import { ask, type WriteRisk } from '../query/writeGuard';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { reloadTable, tableKey } from './tableLinks';

	/**
	 * The preview of "delete with dependent rows" or "update key everywhere" (see shared/rowCascade):
	 * the rows reached over foreign keys per key and level, what happens to them, the statements in
	 * order. Running asks like the console does (protected connection, row threshold) and runs exactly
	 * what is shown, in one transaction.
	 */
	const props = defineProps<{ connection: Connection; id: string; schema: string; table: string }>();
	const emit = defineEmits<{ close: [] }>();
	const { t, locale } = useI18n();
	const { statusOf, selectConnection } = useExplorer();
	const { settings, loadWriteSafety } = useWriteSafety();

	const target = computed(() => cascadeTarget(props.id));
	const kind = computed(() => target.value?.kind ?? cascadeKind(props.id));
	const live = computed(() => statusOf(props.connection.id) === 'connected');
	const supported = computed(() => supportsCascade(props.connection.engine));
	const label = (schema: string, table: string): string => (dialectOf(props.connection.engine) === 'sqlite' ? table : `${schema}.${table}`);
	const num = (n: number): string => n.toLocaleString(locale.value);

	// ---- what the user picks: per foreign key delete / detach, or the new key values ----
	const choices = ref<Record<string, DeleteChoice>>({});
	const values = ref<RowKey>(target.value?.kind === 'updateKey' ? { ...target.value.values } : {});
	const keyColumns = computed(() => (target.value?.kind === 'updateKey' ? Object.keys(target.value.key) : []));

	const plan = shallowRef<CascadePlan | null>(null);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const running = ref<boolean>(false);
	const changed = ref<number | null>(null);
	const done = computed(() => changed.value !== null);

	const request = (op: 'plan' | 'apply'): CascadeRequest | null => {
		const t0 = target.value;
		if (!t0) return null;
		// Plain copies: IPC clones its arguments.
		if (t0.kind === 'delete') return { op, kind: 'delete', schema: t0.schema, table: t0.table, keys: JSON.parse(JSON.stringify(t0.keys)), choices: { ...choices.value } };
		return { op, kind: 'updateKey', schema: t0.schema, table: t0.table, key: { ...t0.key }, values: { ...values.value } };
	};

	let ticket = 0;
	async function load(): Promise<void> {
		const r = request('plan');
		if (!r || !live.value || !supported.value || done.value) return;
		const mine = ++ticket;
		loading.value = true;
		error.value = '';
		try {
			const response = await window.api.connections.rowCascade(props.connection.id, r);
			if (mine === ticket) plan.value = response.plan;
		} catch (err) {
			if (mine === ticket) {
				plan.value = null;
				error.value = cleanError(err);
			}
		} finally {
			if (mine === ticket) loading.value = false;
		}
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	watch(
		[live, () => props.id],
		() => {
			void loadWriteSafety();
			void load();
		},
		{ immediate: true },
	);
	watch(choices, () => void load(), { deep: true });
	watch(
		values,
		() => {
			clearTimeout(timer);
			timer = setTimeout(() => void load(), 350);
		},
		{ deep: true },
	);

	// ---- the plan as shown ----
	const groups = computed(() => plan.value?.groups ?? []);
	const statements = computed(() => plan.value?.statements ?? []);
	const sqlText = computed(() => statements.value.map(s => s.sql).join('\n'));
	const totalRows = computed(() => (plan.value?.totals ?? []).reduce((n, x) => n + x.rows, 0));
	const refusal = computed(() => plan.value?.refusal ?? null);
	const refusalText = computed(() => {
		const r = refusal.value;
		if (!r) return '';
		const n = typeof r.values.n === 'number' ? r.values.n : 0;
		return t(`rowCascade.refused.${r.code}`, { ...r.values, ...(typeof r.values.n === 'number' ? { n: num(r.values.n) } : {}) }, n);
	});
	const RULES: Record<FkAction, string> = { cascade: 'CASCADE', restrict: 'RESTRICT', noAction: 'NO ACTION', setNull: 'SET NULL', setDefault: 'SET DEFAULT' };
	/** The dot before an action: red where rows go away, amber where a reference is cut, grey otherwise. */
	const dot = (action: string): string => (action === 'delete' || action === 'copy' ? 'bg-rose-500' : action === 'null' || action === 'dbNull' || action === 'dbDefault' ? 'bg-amber-500' : 'bg-zinc-400');
	const rule = (g: CascadeGroup): string => (g.edge ? (kind.value === 'delete' ? `ON DELETE ${RULES[g.edge.onDelete]}` : `ON UPDATE ${RULES[g.edge.onUpdate]}`) : '');
	const choiceOptions = (g: CascadeGroup) => (g.choices ?? []).map(c => ({ value: c, label: t(`rowCascade.choice.${c}`) }));
	const choiceOf = (g: CascadeGroup): DeleteChoice => (g.action === 'delete' ? 'delete' : g.action === 'dbDefault' ? 'default' : 'null');
	function setChoice(g: CascadeGroup, choice: DeleteChoice): void {
		if (!g.edge || choice === choiceOf(g)) return;
		choices.value = { ...choices.value, [g.edge.id]: choice };
	}
	const expanded = ref<Set<number>>(new Set());
	function toggle(i: number): void {
		const next = new Set(expanded.value);
		if (next.has(i)) next.delete(i);
		else next.add(i);
		expanded.value = next;
	}
	const cellText = (value: string | null): string => (value === null ? 'NULL' : value.length > 80 ? `${value.slice(0, 80)}…` : value);

	// ---- running ----
	const production = computed(() => isProtected(props.connection));
	const canRun = computed(() => !!plan.value && !refusal.value && statements.value.length > 0 && plan.value.transactional && !props.connection.readOnly && live.value && !loading.value && !running.value && !done.value);
	async function runPlan(): Promise<void> {
		const r = request('apply');
		const current = plan.value;
		if (!r || !current || !canRun.value) return;
		await loadWriteSafety();
		const threshold = settings.value.rowThreshold;
		const risks: WriteRisk[] = current.totals.map(x => ({
			sql: statements.value.find(s => s.sql.includes(x.table))?.sql ?? '',
			check: { kind: x.action === 'delete' ? 'delete' : 'update', unfiltered: false, target: label(x.schema, x.table), dml: true },
			rows: x.rows,
			...(x.rows > threshold ? { large: true } : {}),
		}));
		// Like the console: protected connections always ask (with the name typed), others above the row threshold.
		if (production.value || risks.some(x => x.large)) {
			const ok = await ask({ connection: props.connection, protectedEnv: production.value, writes: statements.value.length, risks, threshold, transaction: false, typeName: production.value });
			if (!ok) return;
		}
		running.value = true;
		error.value = '';
		try {
			const response = await window.api.connections.rowCascade(props.connection.id, { ...r, expected: statements.value.map(s => s.sql) });
			if (response.op !== 'apply') return;
			changed.value = response.changed;
			for (const x of current.totals) reloadTable(tableKey(props.connection.id, x.schema, x.table));
			cascadeRan(props.id, { ...values.value });
		} catch (err) {
			error.value = cleanError(err);
			// The data may have changed: show the plan as it is now.
			void load();
		} finally {
			running.value = false;
		}
	}
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3">
			<GitFork class="mr-1 size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ label(schema, table) }}</span>
				<span class="shrink-0 text-xs text-zinc-400">{{ t(`rowCascade.title.${kind}`) }}</span>
			</p>
			<span class="ml-auto" />
			<button type="button" class="tool" :title="t('rowCascade.recheck')" :disabled="!live || loading || done || !target" @click="load"><RefreshCw class="size-4" :class="{ 'animate-spin': loading }" /></button>
		</div>

		<div class="min-h-0 flex-1 overflow-auto">
			<div class="flex max-w-5xl flex-col gap-6 px-5 py-4 text-xs">
				<p class="max-w-3xl leading-relaxed text-zinc-500">{{ t(`rowCascade.explain.${kind}`) }}</p>
				<p v-if="!target" class="text-zinc-500">{{ t('rowCascade.noTarget') }}</p>
				<p v-else-if="!supported" class="text-zinc-500">{{ t('rowCascade.unsupported') }}</p>
				<p v-else-if="!live" class="text-zinc-500">{{ t('rowCascade.notConnected') }}</p>
				<template v-else>
					<!-- The key: current and new values -->
					<section v-if="target.kind === 'updateKey'">
						<div class="section-head"
							><h3>{{ t('rowCascade.key.title') }}</h3></div
						>
						<div class="grid max-w-2xl grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-4 gap-y-2">
							<span class="text-zinc-500">{{ t('rowCascade.key.column') }}</span>
							<span class="text-zinc-500">{{ t('rowCascade.key.current') }}</span>
							<span class="text-zinc-500">{{ t('rowCascade.key.next') }}</span>
							<template v-for="column in keyColumns" :key="column">
								<span class="truncate font-mono text-zinc-900">{{ column }}</span>
								<span class="truncate font-mono text-zinc-500" data-selectable>{{ target.key[column] ?? 'NULL' }}</span>
								<input v-model="values[column]" class="field-input h-7 px-2 font-mono text-xs" spellcheck="false" :disabled="done || running" />
							</template>
						</div>
					</section>

					<div v-if="loading && !plan" class="flex items-center gap-2 text-zinc-400"><LoaderCircle class="size-3.5 animate-spin" /> {{ t('rowCascade.planning') }}</div>
					<div v-if="refusal" class="flex max-w-3xl items-start gap-2 rounded-lg border border-zinc-200 px-3 py-2.5 leading-relaxed text-zinc-700">
						<TriangleAlert class="mt-0.5 size-3.5 shrink-0 text-amber-600" />
						<p>
							<span class="font-medium text-zinc-900">{{ t('rowCascade.refused.title') }}.</span> {{ refusalText }}
						</p>
					</div>

					<template v-if="plan && !refusal">
						<!-- What changes, per table: the figures first -->
						<section>
							<div class="section-head"
								><h3>{{ t('rowCascade.summary') }}</h3></div
							>
							<div class="flex flex-wrap gap-x-10 gap-y-3">
								<div v-for="x in plan.totals" :key="`${x.schema}.${x.table}.${x.action}`" class="flex min-w-0 flex-col gap-0.5">
									<span class="text-xl leading-7 text-zinc-900 tabular-nums">{{ num(x.rows) }}</span>
									<span class="flex min-w-0 items-center gap-1.5 text-zinc-500">
										<span class="size-1.5 shrink-0 rounded-full" :class="dot(x.action)" />
										<span class="truncate font-mono">{{ label(x.schema, x.table) }}</span>
										<span class="shrink-0">{{ t(`rowCascade.verb.${x.action}`, x.rows) }}</span>
									</span>
								</div>
							</div>
						</section>

						<!-- Rows per foreign key and level -->
						<section>
							<div class="section-head"
								><h3>{{ t('rowCascade.affected') }}</h3></div
							>
							<ul class="overflow-hidden rounded-lg border border-zinc-200">
								<li v-for="(g, i) in groups" :key="`${g.edge?.id ?? 'root'}`" class="border-b border-zinc-100 last:border-b-0">
									<div class="flex min-h-10 items-center gap-2 py-1.5 pr-2" :style="{ paddingLeft: `${8 + g.depth * 20}px` }">
										<button
											type="button"
											class="grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
											:title="expanded.has(i) ? t('rowCascade.hideSample') : t('rowCascade.showSample')"
											:aria-expanded="expanded.has(i)"
											@click="toggle(i)"
										>
											<ChevronRight class="size-3.5 transition-transform" :class="expanded.has(i) ? 'rotate-90' : ''" />
										</button>
										<div class="flex min-w-0 flex-1 flex-col gap-0.5">
											<p class="flex min-w-0 items-baseline gap-2">
												<span class="truncate font-mono text-zinc-900">{{ label(g.schema, g.table) }}</span>
												<span class="shrink-0 text-zinc-500 tabular-nums">{{ t('rowCascade.rows', { n: num(g.rows) }, g.rows) }}</span>
												<span v-if="!g.edge" class="shrink-0 text-zinc-400">{{ t('rowCascade.start') }}</span>
											</p>
											<p v-if="g.edge" class="truncate font-mono text-[11px] text-zinc-400" :title="`${g.edge.name} · ${g.edge.childColumns.join(', ')} → ${label(g.edge.parentSchema, g.edge.parentTable)} · ${rule(g)}`">
												{{ g.edge.childColumns.join(', ') }} → {{ label(g.edge.parentSchema, g.edge.parentTable) }} · {{ rule(g) }}
											</p>
											<p v-for="c in g.changes ?? []" :key="c.column" class="truncate font-mono text-[11px] text-zinc-500" data-selectable>{{
												t('rowCascade.change', { column: c.column, from: c.from ?? 'NULL', to: c.to ?? 'NULL' })
											}}</p>
										</div>
										<div v-if="(g.choices?.length ?? 0) > 1 && !done" class="w-52 shrink-0">
											<UiSelect :model-value="choiceOf(g)" :options="choiceOptions(g)" :label="t('rowCascade.affected')" variant="field" @update:model-value="setChoice(g, $event)" />
										</div>
										<span v-else class="flex shrink-0 items-center gap-1.5 pr-1 text-zinc-500"> <span class="size-1.5 rounded-full" :class="dot(g.action)" />{{ t(`rowCascade.action.${g.action}`) }} </span>
									</div>
									<div v-if="expanded.has(i)" class="pr-3 pb-3" :style="{ paddingLeft: `${40 + g.depth * 20}px` }">
										<div v-if="g.sample.rows.length" class="overflow-x-auto rounded-md border border-zinc-200">
											<table class="w-full">
												<thead class="bg-zinc-50">
													<tr>
														<th v-for="c in g.sample.columns" :key="c" class="h-7 border-b border-zinc-200 px-2.5 text-left font-medium whitespace-nowrap text-zinc-500">{{ c }}</th>
													</tr>
												</thead>
												<tbody>
													<tr v-for="(row, r) in g.sample.rows" :key="r" class="border-b border-zinc-100 last:border-b-0">
														<td v-for="(cell, c) in row" :key="c" class="h-7 px-2.5 font-mono whitespace-nowrap tabular-nums" :class="cell === null ? 'text-zinc-400' : 'text-zinc-700'" data-selectable>{{
															cellText(cell)
														}}</td>
													</tr>
												</tbody>
											</table>
										</div>
										<p v-if="g.sample.rows.length < g.rows" class="mt-1.5 text-zinc-400 tabular-nums">{{ t('rowCascade.sampleOf', { shown: g.sample.rows.length, n: num(g.rows) }) }}</p>
									</div>
								</li>
							</ul>
							<!-- How tystie goes about it -->
							<div v-if="plan.strategy || plan.notes.length" class="mt-3 flex max-w-3xl gap-2 leading-relaxed text-zinc-500">
								<Info class="mt-0.5 size-3.5 shrink-0 text-zinc-400" />
								<div class="flex flex-col gap-1">
									<p v-if="plan.strategy">{{ t(`rowCascade.strategy.${plan.strategy}`) }}</p>
									<p v-for="note in plan.notes" :key="note.code">{{ t(`rowCascade.notes.${note.code}`, { n: Number(note.values?.n ?? 0) }, Number(note.values?.n ?? 0)) }}</p>
								</div>
							</div>
						</section>

						<!-- The statements, children before parents -->
						<section>
							<div class="section-head">
								<h3>{{ t('rowCascade.statements') }}</h3>
								<span class="font-mono text-zinc-400 tabular-nums">{{ num(statements.length) }}</span>
							</div>
							<p v-if="!statements.length" class="text-zinc-500">{{ t('rowCascade.nothing') }}</p>
							<div v-else class="overflow-hidden rounded-lg border border-zinc-200">
								<UiCodeView :text="sqlText" language="sql" :engine="connection.engine" fit :max-height="360" />
							</div>
						</section>
					</template>
					<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
				</template>
			</div>
		</div>

		<footer v-if="target && supported && live" class="flex h-14 shrink-0 items-center gap-3 border-t border-zinc-100 bg-zinc-50/60 px-4 text-xs">
			<p v-if="done" class="flex min-w-0 items-center gap-2 text-zinc-700">
				<CircleCheck class="size-3.5 shrink-0 text-emerald-600" /> {{ t('rowCascade.done', { n: num(changed ?? 0) }, changed ?? 0) }}
				<span class="truncate text-zinc-500">{{ t('rowCascade.doneHint') }}</span>
			</p>
			<p v-else-if="connection.readOnly" class="text-zinc-500">{{ t('rowCascade.readOnly') }}</p>
			<p v-else-if="production" class="flex min-w-0 items-center gap-2 text-zinc-700"><TriangleAlert class="size-3.5 shrink-0 text-danger" /> {{ t('rowCascade.production', { name: connection.name }) }}</p>
			<p v-else-if="plan && !refusal" class="min-w-0 truncate text-zinc-500" :title="plan.transactional ? t('rowCascade.transaction') : t('rowCascade.noTransaction')">
				{{ plan.transactional ? t('rowCascade.transaction') : t('rowCascade.noTransaction') }}
			</p>
			<span class="ml-auto" />
			<button v-if="done" type="button" class="btn-secondary h-8 px-3" @click="emit('close')">{{ t('rowCascade.close') }}</button>
			<button v-else type="button" class="h-8 shrink-0 px-3" :class="kind === 'delete' || production ? 'btn-danger' : 'btn-primary'" :disabled="!canRun || totalRows === 0" @click="runPlan">
				{{ running ? t('rowCascade.running') : t(`rowCascade.run.${kind}`) }}
			</button>
		</footer>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.section-head {
		@apply mb-2 flex h-6 items-center gap-2;
	}
	.section-head h3 {
		@apply font-medium text-zinc-700;
	}
	.tool {
		@apply grid size-7 place-items-center rounded-md transition-colors text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
