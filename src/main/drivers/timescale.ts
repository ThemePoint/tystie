import type { SchemaInfo } from '../../shared/ipc';
import type { Catalog, Run } from './catalog';

/** TimescaleDB's own schemas: chunks, its catalog and functions; hidden like pg_toast. */
const internal = (schema: string): boolean => schema.startsWith('_timescaledb_');

const HYPERTABLES_SQL = `
	select h.hypertable_schema as schema, h.hypertable_name as name, 'hypertable' as note,
		coalesce(hypertable_size(format('%I.%I', h.hypertable_schema, h.hypertable_name)::regclass), 0) as size,
		coalesce(approximate_row_count(format('%I.%I', h.hypertable_schema, h.hypertable_name)::regclass), 0) as rows
	from timescaledb_information.hypertables h
	union all
	select view_schema, view_name, 'continuous aggregate', null, null from timescaledb_information.continuous_aggregates`;

/**
 * PostgreSQL's catalog with TimescaleDB on top: hypertables and continuous aggregates are marked in the
 * tree, with the size and rows of their chunks (the parent table itself is empty); the chunk schemas are
 * left out. A database without the extension reads as plain PostgreSQL.
 */
export function timescaleCatalog(run: Run, base: Catalog): Catalog {
	return {
		...base,
		async schemas(): Promise<SchemaInfo[]> {
			const [schemas, marked] = await Promise.all([base.schemas(), run(HYPERTABLES_SQL).catch(() => [])]);
			const byName = new Map(marked.map(m => [`${String(m.schema)}.${String(m.name)}`, m]));
			return schemas
				.filter(s => !internal(s.name))
				.map(s => ({
					...s,
					tables: s.tables.map(t => {
						const m = byName.get(`${s.name}.${t.name}`);
						if (!m) return t;
						return { ...t, note: String(m.note), ...(m.size === null ? {} : { sizeBytes: Number(m.size), rowEstimate: Number(m.rows) }) };
					}),
				}));
		},
		async columns() {
			const all = await base.columns();
			return Object.fromEntries(Object.entries(all).filter(([schema]) => !internal(schema)));
		},
	};
}
