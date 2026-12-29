import type { CellValue } from '../../../shared/ipc';
import type { TableFilter } from '../../../shared/sqlNames';
import { mongoCollection } from '../../../shared/mongoNames';
import { filterDocument, isFilterExpression } from '../../../shared/mongoFilterExpression';

/**
 * Filters and queries of the data view for MongoDB, in mongosh syntax: a filter is a document
 * (`{ status: 'paid' }`) or an expression (`status = 'paid'`, see shared/mongoFilterExpression);
 * conditions from context menus join it in the same form.
 */
const key = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));

/** A cell value as it is written in a filter, following the column's BSON type (see main/drivers/mongodb). */
export function mongoValue(value: CellValue | undefined, type?: string): string {
	if (value === null || value === undefined) return 'null';
	if (type === 'objectId' && /^[0-9a-f]{24}$/i.test(value)) return `ObjectId('${value}')`;
	if (type === 'date') return `ISODate('${value}')`;
	if ((type === 'int' || type === 'double' || type === 'long' || type === 'decimal') && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value)) return value;
	if (type === 'bool' && /^(true|false)$/.test(value)) return value;
	if ((type === 'object' || type === 'array') && /^[[{]/.test(value.trim())) return value;
	return JSON.stringify(value);
}

/**
 * `{ field: value }`, or `{ field: { $ne: value } }` when negated; written as an expression
 * (`field = value`, `field is null`) when the filter there already is one.
 */
export function mongoCondition(column: string, value: CellValue | undefined, type: string | undefined, negate: boolean = false, expression: boolean = false): string {
	if (!expression) return negate ? `{ ${key(column)}: { $ne: ${mongoValue(value, type)} } }` : `{ ${key(column)}: ${mongoValue(value, type)} }`;
	const field = /^[A-Za-z_$][\w$.]*$/.test(column) ? column : JSON.stringify(column);
	if (value === null || value === undefined) return `${field} is ${negate ? 'not ' : ''}null`;
	return `${field} ${negate ? '!=' : '='} ${mongoValue(value, type)}`;
}

/** Adds a condition to a filter, in the filter's own form (document or expression). */
export function mongoAnd(existing: string, condition: string): string {
	const text = existing.trim();
	if (!text) return condition;
	if (!isFilterExpression(text)) return `{ $and: [${text}, ${condition}] }`;
	return `${/\bor\b|\|\|/i.test(text) ? `(${text})` : text} and ${condition}`;
}

/** `"total" desc, "name"` (from the column headers) as a sort document. */
export function mongoSort(orderBy: string | undefined): string {
	const text = orderBy?.trim() ?? '';
	if (!text || text.startsWith('{')) return text;
	const fields = text.split(',').map(part => {
		const m = /^\s*(?:"((?:[^"]|"")+)"|(\S+))\s*(asc|desc)?\s*$/i.exec(part);
		return m ? `${key((m[1] ?? m[2]).replace(/""/g, '"'))}: ${m[3]?.toLowerCase() === 'desc' ? -1 : 1}` : part.trim();
	});
	return `{ ${fields.join(', ')} }`;
}

/** The data view's query for a console or an export: `db.getCollection('x').find({…}).sort({…}).limit(n)`. */
export function mongoFind(table: string, filter: TableFilter = {}, limit?: number, database?: string): string {
	const target = mongoCollection(table, database);
	const sort = mongoSort(filter.orderBy);
	let where = filter.where?.trim() || '{}';
	try {
		where = filterDocument(where) || '{}';
	} catch {
		// Left as typed: the console shows the same error the data view did.
	}
	return `${target}.find(${where})${sort ? `.sort(${sort})` : ''}${limit ? `.limit(${limit})` : ''}`;
}
