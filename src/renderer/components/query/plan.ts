import type { QueryResult } from '../../../shared/ipc';
import { dialectOf, isSqlPlatform } from '../../../shared/platforms';
import type { PlatformId } from '../../../shared/platforms';

/** One step of an execution plan, in a shape all databases fit into. */
export interface PlanNode {
	label: string;
	detail: string;
	/** Estimated cost including the steps below (PostgreSQL, MySQL). */
	cost?: number;
	rows?: number;
	/** Measured milliseconds including the steps below (ANALYZE only). */
	time?: number;
	children: PlanNode[];
}

/** The EXPLAIN statement for a database; null where no plan can be shown. */
export function explainSql(engine: PlatformId, sql: string, analyze: boolean): string | null {
	const statement = sql.trim().replace(/;\s*$/, '');
	// CockroachDB and Redshift copy EXPLAIN only partly (no JSON format). TiDB, PlanetScale (Vitess) and
	// SingleStore have EXPLAIN formats of their own (no MySQL tree).
	if (['cockroachdb', 'redshift', 'tidb', 'planetscale', 'singlestore'].includes(engine) || !isSqlPlatform(engine)) return null;
	if (dialectOf(engine) === 'postgres') return `explain (format json${analyze ? ', analyze, buffers' : ''}) ${statement}`;
	if (dialectOf(engine) === 'mysql') return analyze ? `explain analyze ${statement}` : `explain format=tree ${statement}`;
	if (dialectOf(engine) === 'sqlite') return `explain query plan ${statement}`;
	return null;
}

const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

type PgPlan = Record<string, unknown> & { Plans?: PgPlan[] };

function fromPostgres(plan: PgPlan): PlanNode {
	const parts = [
		plan['Relation Name'] ? `on ${String(plan['Relation Name'])}${plan.Alias && plan.Alias !== plan['Relation Name'] ? ` ${String(plan.Alias)}` : ''}` : '',
		plan['Index Name'] ? `using ${String(plan['Index Name'])}` : '',
		...['Index Cond', 'Hash Cond', 'Merge Cond', 'Join Filter', 'Filter', 'Recheck Cond'].map(k => (plan[k] ? `${k.toLowerCase()}: ${String(plan[k])}` : '')),
		Array.isArray(plan['Sort Key']) ? `sort: ${(plan['Sort Key'] as string[]).join(', ')}` : '',
		Array.isArray(plan['Group Key']) ? `group: ${(plan['Group Key'] as string[]).join(', ')}` : '',
	];
	const loops = num(plan['Actual Loops']) ?? 1;
	const actual = num(plan['Actual Total Time']);
	return {
		label: [plan['Join Type'] && plan['Node Type'] !== 'Hash' ? `${String(plan['Join Type'])}` : '', String(plan['Node Type'] ?? '')].filter(Boolean).join(' '),
		detail: parts.filter(Boolean).join(' · '),
		cost: num(plan['Total Cost']),
		rows: num(plan['Actual Rows']) !== undefined ? num(plan['Actual Rows'])! * loops : num(plan['Plan Rows']),
		time: actual !== undefined ? actual * loops : undefined,
		children: (plan.Plans ?? []).map(fromPostgres),
	};
}

/** MySQL's tree format: `-> Step  (cost=… rows=…) (actual time=a..b rows=… loops=…)`, indented by depth. */
function fromMysqlTree(text: string): PlanNode | null {
	const root: PlanNode = { label: 'Plan', detail: '', children: [] };
	const stack: { depth: number; node: PlanNode }[] = [{ depth: -1, node: root }];
	for (const line of text.split('\n')) {
		const match = /^(\s*)-> (.*)$/.exec(line);
		if (!match) continue;
		const depth = match[1].length;
		const body = match[2];
		const [label, ...rest] = body.split(/\s{2,}\(/);
		const cost = /cost=([\d.e+]+)/.exec(body);
		const rows = /actual time=[\d.]+\.\.([\d.]+) rows=([\d.e+]+) loops=(\d+)/.exec(body) ?? null;
		const estimate = /\brows=([\d.e+]+)/.exec(body);
		const node: PlanNode = {
			label: label.replace(/:.*$/, '').trim(),
			detail: label.includes(':') ? label.slice(label.indexOf(':') + 1).trim() : '',
			cost: cost ? Number(cost[1]) : undefined,
			rows: rows ? Number(rows[2]) * Number(rows[3]) : estimate ? Number(estimate[1]) : undefined,
			time: rows ? Number(rows[1]) * Number(rows[3]) : undefined,
			children: [],
		};
		void rest;
		while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
		stack[stack.length - 1].node.children.push(node);
		stack.push({ depth, node });
	}
	return root.children.length === 1 ? root.children[0] : root.children.length ? root : null;
}

/** SQLite: rows of `id, parent, notused, detail`. */
function fromSqlite(result: QueryResult): PlanNode | null {
	const nodes = new Map<string, PlanNode>();
	const root: PlanNode = { label: 'Plan', detail: '', children: [] };
	for (const [id, parent, , detail] of result.rows) {
		const node: PlanNode = { label: String(detail ?? ''), detail: '', children: [] };
		nodes.set(String(id), node);
		(nodes.get(String(parent)) ?? root).children.push(node);
	}
	return root.children.length === 1 ? root.children[0] : root.children.length ? root : null;
}

/** Reads what EXPLAIN returned into a tree; null when it is not a format we know. */
export function parsePlan(engine: PlatformId, result: QueryResult): PlanNode | null {
	try {
		if (dialectOf(engine) === 'postgres') {
			const parsed = JSON.parse(result.rows[0]?.[0] ?? '') as { Plan: PgPlan }[];
			return parsed[0]?.Plan ? fromPostgres(parsed[0].Plan) : null;
		}
		if (dialectOf(engine) === 'mysql') return fromMysqlTree(result.rows.map(r => r[0] ?? '').join('\n'));
		if (dialectOf(engine) === 'sqlite') return fromSqlite(result);
	} catch {
		return null;
	}
	return null;
}

/** Cost or time of a step without the steps below it. */
export function selfWeight(node: PlanNode): number {
	const own = node.time ?? node.cost ?? 0;
	const below = node.children.reduce((sum, c) => sum + (node.time !== undefined ? (c.time ?? 0) : (c.cost ?? 0)), 0);
	return Math.max(0, own - below);
}
