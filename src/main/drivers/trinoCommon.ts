import { isDateOnly, type BoundStatement } from '../../shared/sqlParams';

/**
 * What the Trino driver and the Athena driver share: Trino's SQL literals and names, the explorer's
 * `catalog.schema`, and bound values as literals (both bind by putting literals into the statement:
 * Trino through EXECUTE … USING, Athena through its execution parameters).
 */

/** String literal: Trino has no backslash escapes, a quote is doubled. */
export const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;
/** Quoted name. */
export const qi = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** `catalog.schema` of the explorer → its parts (catalog names have no dots). */
export function splitSchema(schema: string): { catalog: string; schema: string } {
	const dot = schema.indexOf('.');
	return dot < 0 ? { catalog: '', schema } : { catalog: schema.slice(0, dot), schema: schema.slice(dot + 1) };
}

/** `"catalog"."schema"."table"`. */
export function qualified(schema: string, table: string): string {
	const s = splitSchema(schema);
	return `${s.catalog ? `${qi(s.catalog)}.` : ''}${qi(s.schema)}.${qi(table)}`;
}

/** A timestamp as entered (ISO with T, Z or an offset) in the form Trino's literals read. */
function timestampLiteral(value: string): string {
	const v = value.trim().replace('T', ' ');
	const zone = /(Z|[+-]\d{2}:?\d{2})$/.exec(v);
	if (!zone) return `TIMESTAMP ${lit(v)}`;
	const local = v.slice(0, zone.index).trim();
	return `TIMESTAMP ${lit(`${local} ${zone[1] === 'Z' ? 'UTC' : zone[1]}`)}`;
}

/** The values of a bound statement as Trino literals, in order. Lists are refused. */
export function boundLiterals(bound: BoundStatement): string[] {
	return bound.values.map((v, i) => {
		if (Array.isArray(v)) throw new Error('A list can not be bound here. Use one parameter per value, e.g. in (?, ?)');
		if (v === null) return 'NULL';
		if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
		if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
		if (bound.types[i] === 'number' && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(v.trim())) return v.trim();
		if (bound.types[i] === 'datetime') return isDateOnly(v) ? `DATE ${lit(v.trim())}` : timestampLiteral(v);
		return lit(v);
	});
}

/** Bytes for a notice line (B, KB, MB, …). */
export function bytesText(n: number): string {
	const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
	let value = n;
	let unit = 0;
	while (value >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[unit]}`;
}

/** Runs `fn` over `items`, `limit` at a time. */
export async function eachLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i]);
			}
		}),
	);
	return out;
}
