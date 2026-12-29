import { BSON, type Document, type MongoClient } from 'mongodb';
import { mongoCollection } from '../../shared/mongoNames';
import { collectionNameProblem, fieldProblem, type MongoAction, type MongoAdminRequest, type MongoAdminResponse, type MongoCollectionInfo, type MongoFeatures, type MongoIndexInfo, type MongoIndexSpec } from '../../shared/mongoAdmin';
import { parseDocument } from './mongoShell';
import { toNumber } from './types';

/**
 * Collections, indexes and validators of MongoDB (see shared/mongoAdmin). Each action becomes one server
 * command and the mongosh line that does the same; the line is the preview, the command is what runs,
 * both from the same builder.
 */

const { EJSON } = BSON;

interface Planned {
	database: string;
	command: Document;
	/** The same in mongosh syntax: what the preview shows. */
	shell: string;
}

/** A document typed in mongosh syntax or (Extended) JSON, with `{ $date: … }` and the like read as their BSON types. */
function documentOf(source: string, what: string): Document {
	return EJSON.parse(EJSON.stringify(parseDocument(source, what), { relaxed: false }), { relaxed: false }) as Document;
}

const wholeNumber = (n: number | null, what: string, min: number, max: number = 2 ** 53): number | null => {
	if (n === null) return null;
	if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what} must be a whole number from ${min}`);
	return n;
};

/** The key document of an index, in key order. */
function keyDocument(spec: MongoIndexSpec, features: MongoFeatures): Document {
	if (!spec.keys.length) throw new Error('An index needs at least one field');
	const key: Document = {};
	for (const k of spec.keys) {
		if (!features.keyTypes.includes(k.type)) throw new Error(`This server does not support ${k.type} indexes`);
		const field = k.field.trim();
		if (k.type === 'wildcard') {
			if (field && fieldProblem(field)) throw new Error(fieldProblem(field) ?? '');
			key[field ? `${field}.$**` : '$**'] = 1;
			continue;
		}
		const problem = fieldProblem(field);
		if (problem) throw new Error(problem);
		if (field in key) throw new Error(`${field} is in the index twice`);
		key[field] = k.type === '1' ? 1 : k.type === '-1' ? -1 : k.type;
	}
	return key;
}

/** The name mongosh gives an index: `status_1_createdAt_-1`. */
const defaultName = (key: Document): string =>
	Object.entries(key)
		.map(([field, value]) => `${field}_${String(value)}`)
		.join('_');

/** `collated`: the collection has a collation of its own (text indexes then need the simple one). */
function plan(action: MongoAction, features: MongoFeatures, defaultDb: string | undefined, shell: (value: unknown) => string, collated: boolean = false): Planned {
	const database = action.schema;
	const dbExpr = database === defaultDb ? 'db' : `db.getSiblingDB(${JSON.stringify(database)})`;
	if (!database) throw new Error('No database');
	if (action.op === 'createCollection') {
		const s = action.spec;
		const name = s.name.trim();
		const problem = collectionNameProblem(name);
		if (problem) throw new Error(problem);
		const options: Document = {};
		if (s.kind === 'capped') {
			if (!features.capped) throw new Error('This server has no capped collections');
			const size = wholeNumber(s.cappedSize, 'The size', 1);
			if (size === null) throw new Error('A capped collection needs a size');
			options.capped = true;
			options.size = size;
			const max = wholeNumber(s.cappedMax, 'The document limit', 1);
			if (max !== null) options.max = max;
		}
		if (s.kind === 'timeseries') {
			if (!features.timeSeries) throw new Error('Time series collections need MongoDB 5.0 or later');
			const timeField = s.timeField.trim();
			const metaField = s.metaField.trim();
			if (fieldProblem(timeField) || timeField.includes('.')) throw new Error('The time field must be a top-level field name');
			if (metaField && (fieldProblem(metaField) || metaField.includes('.'))) throw new Error('The meta field must be a top-level field name');
			if (metaField === timeField) throw new Error('The meta field must differ from the time field');
			if (!['seconds', 'minutes', 'hours'].includes(s.granularity)) throw new Error('Unknown granularity');
			options.timeseries = { timeField, ...(metaField ? { metaField } : {}), granularity: s.granularity };
			const ttl = wholeNumber(s.expireAfterSeconds, 'The expiry', 1);
			if (ttl !== null) options.expireAfterSeconds = ttl;
		}
		if (s.validator.trim()) {
			if (!features.validator) throw new Error('This server does not support validators');
			if (s.kind === 'timeseries') throw new Error('Time series collections can not have a validator');
			options.validator = documentOf(s.validator, 'Validator');
			options.validationLevel = s.validationLevel;
			options.validationAction = s.validationAction;
		}
		if (s.collationLocale.trim()) {
			if (!features.collation) throw new Error('This server does not support collations');
			if (!/^[A-Za-z]{2,3}([_@][\w=@-]+)?$|^simple$/.test(s.collationLocale.trim())) throw new Error('Unknown collation locale');
			const strength = wholeNumber(s.collationStrength, 'The strength', 1, 5);
			options.collation = { locale: s.collationLocale.trim(), ...(strength !== null ? { strength } : {}) };
		}
		return { database, command: { create: name, ...options }, shell: `${dbExpr}.createCollection(${JSON.stringify(name)}${Object.keys(options).length ? `, ${shell(options)}` : ''})` };
	}

	const table = action.table;
	if (!table) throw new Error('No collection');
	const collection = mongoCollection(table, database === defaultDb ? undefined : database);
	if (action.op === 'createIndex') {
		const s = action.spec;
		const key = keyDocument(s, features);
		const types = s.keys.map(k => k.type);
		const special = types.find(t => t === 'text' || t === 'hashed' || t === 'wildcard');
		const ttl = wholeNumber(s.expireAfterSeconds, 'The TTL', 0, 2147483647);
		if (ttl !== null && (s.keys.length !== 1 || special)) throw new Error('A TTL index has exactly one field (a date), ascending or descending');
		if (s.unique && (types.includes('hashed') || types.includes('wildcard'))) throw new Error(`${types.includes('hashed') ? 'Hashed' : 'Wildcard'} indexes can not be unique`);
		if (s.sparse && s.partialFilter.trim()) throw new Error('An index is either sparse or partial, not both');
		if (s.hidden && !features.hiddenIndexes) throw new Error('Hidden indexes need MongoDB 4.4 or later');
		const name = s.name.trim() || defaultName(key);
		if (name.length > 127) throw new Error('The index name is too long (at most 127 characters)');
		if (name === '_id_') throw new Error('_id_ is the name of the _id index');
		const options: Document = { name };
		if (s.unique) options.unique = true;
		if (s.sparse) options.sparse = true;
		if (ttl !== null) options.expireAfterSeconds = ttl;
		if (s.partialFilter.trim()) {
			const filter = documentOf(s.partialFilter, 'Partial filter');
			if (!Object.keys(filter).length) throw new Error('The partial filter is empty');
			options.partialFilterExpression = filter;
		}
		if (s.hidden) options.hidden = true;
		// Text indexes compare binary only; on a collection with a collation they must say so.
		if (types.includes('text') && collated) options.collation = { locale: 'simple' };
		return { database, command: { createIndexes: table, indexes: [{ key, ...options }] }, shell: `${collection}.createIndex(${shell(key)}, ${shell(options)})` };
	}
	if (action.op === 'dropIndex' || action.op === 'hideIndex') {
		if (!action.name) throw new Error('No index');
		if (action.name === '_id_') throw new Error(`The _id index can not be ${action.op === 'dropIndex' ? 'dropped' : 'hidden'}`);
		if (action.op === 'dropIndex') return { database, command: { dropIndexes: table, index: action.name }, shell: `${collection}.dropIndex(${JSON.stringify(action.name)})` };
		if (!features.hiddenIndexes) throw new Error('Hidden indexes need MongoDB 4.4 or later');
		return { database, command: { collMod: table, index: { name: action.name, hidden: action.hidden } }, shell: `${collection}.${action.hidden ? 'hideIndex' : 'unhideIndex'}(${JSON.stringify(action.name)})` };
	}
	// setValidator: an empty validator removes it.
	if (!features.validator) throw new Error('This server does not support validators');
	const v = action.validator;
	const command: Document = { collMod: table, validator: v.validator.trim() ? documentOf(v.validator, 'Validator') : {}, validationLevel: v.validationLevel, validationAction: v.validationAction };
	return { database, command, shell: `${dbExpr}.runCommand(${shell(command)})` };
}

const LEVELS = ['strict', 'moderate', 'off'];
const ACTIONS = ['error', 'warn'];

async function collectionInfo(client: MongoClient, schema: string, table: string, shell: (value: unknown) => string): Promise<MongoCollectionInfo> {
	const db = client.db(schema);
	const [info] = await db.listCollections({ name: table }, { nameOnly: false }).toArray();
	if (!info) throw new Error('The collection was not found');
	const options = ('options' in info ? info.options : {}) ?? {};
	const kind = info.type === 'view' ? 'view' : info.type === 'timeseries' ? 'timeseries' : 'collection';
	const validator = options.validator && Object.keys(options.validator as Document).length ? EJSON.stringify(options.validator, undefined, 2, { relaxed: true }) : '';
	const base = {
		kind,
		capped: !!options.capped,
		validator,
		validationLevel: LEVELS.includes(options.validationLevel) ? options.validationLevel : 'strict',
		validationAction: ACTIONS.includes(options.validationAction) ? options.validationAction : 'error',
	} as const;
	if (kind === 'view') return { ...base, indexes: [] };
	let sizes: Record<string, unknown> = {};
	try {
		const [stats] = await db
			.collection(table)
			.aggregate([{ $collStats: { storageStats: {} } }])
			.toArray();
		sizes = (stats?.storageStats?.indexSizes as Record<string, unknown>) ?? {};
	} catch {
		// No rights for collStats (or DocumentDB without it): no sizes.
	}
	const indexes: MongoIndexInfo[] = (await db.collection(table).listIndexes().toArray()).map(ix => {
		const { key, name, unique, sparse, hidden, expireAfterSeconds, partialFilterExpression, ...rest } = ix as Document;
		delete rest.v;
		delete rest.ns;
		// The collation every index inherits from its collection, short: locale and strength.
		if (rest.collation) rest.collation = { locale: rest.collation.locale, ...(rest.collation.strength !== undefined ? { strength: rest.collation.strength } : {}) };
		const keys: MongoIndexInfo['keys'] = [];
		for (const [field, value] of Object.entries(key as Document)) {
			// Text indexes keep their fields in `weights`; the key has _fts and _ftsx instead.
			if (field === '_fts' || field === '_ftsx') {
				if (field === '_fts') for (const f of Object.keys((rest.weights as Document | undefined) ?? {})) keys.push({ field: f, type: 'text' });
				continue;
			}
			if (field === '$**' || field.endsWith('.$**')) keys.push({ field: field.replace(/\.?\$\*\*$/, ''), type: 'wildcard' });
			else keys.push({ field, type: typeof value === 'string' ? value : Number(value) < 0 ? '-1' : '1' });
		}
		return {
			name: String(name),
			keys,
			primary: name === '_id_',
			unique: !!unique || name === '_id_',
			sparse: !!sparse,
			hidden: !!hidden,
			expireAfterSeconds: expireAfterSeconds === undefined ? null : toNumber(expireAfterSeconds),
			partialFilter: partialFilterExpression ? shell(partialFilterExpression) : null,
			other: Object.keys(rest).length ? shell(rest) : null,
			sizeBytes: sizes[String(name)] === undefined ? null : toNumber(sizes[String(name)]),
		};
	});
	return { ...base, indexes };
}

async function hasCollation(client: MongoClient, schema: string, table: string): Promise<boolean> {
	const [info] = await client.db(schema).listCollections({ name: table }, { nameOnly: false }).toArray();
	const locale = (info && 'options' in info ? (info.options?.collation as Document | undefined) : undefined)?.locale;
	return !!locale && locale !== 'simple';
}

/** Structure requests of a MongoDB session; `readOnly` refuses everything that changes something. */
export function mongoAdmin(client: MongoClient, features: MongoFeatures, defaultDb: string | undefined, readOnly: boolean, shell: (value: unknown) => string) {
	return async (request: MongoAdminRequest): Promise<MongoAdminResponse> => {
		if (request.op === 'features') return { op: 'features', features };
		if (request.op === 'collection') return { op: 'collection', info: await collectionInfo(client, request.schema, request.table, shell) };
		if (readOnly) throw new Error('This connection is read-only');
		const a = request.action;
		const collated = a.op === 'createIndex' && a.spec.keys.some(k => k.type === 'text') ? await hasCollation(client, a.schema, a.table) : false;
		const planned = plan(a, features, defaultDb, shell, collated);
		if (request.op === 'preview') return { op: 'preview', command: planned.shell };
		if (planned.shell !== request.expected) throw new Error('The command differs from the preview. Check it again');
		await client.db(planned.database).command(planned.command);
		return { op: 'apply', command: planned.shell };
	};
}
