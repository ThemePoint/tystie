/**
 * Structure of MongoDB databases (renderer/components/explorer/Mongo*Dialog, main/drivers/mongoAdmin):
 * new collections (capped, time series, validator, collation), indexes (create, drop, hide) and a
 * collection's validator. Main writes each change as one mongosh command, shows it and runs exactly that.
 */

/** A key of an index: ascending, descending or one of the special kinds. `wildcard`: `field.$**` (or `$**` without a field). */
export type MongoKeyType = '1' | '-1' | 'text' | '2dsphere' | 'hashed' | 'wildcard';
export const MONGO_KEY_TYPES: MongoKeyType[] = ['1', '-1', 'text', '2dsphere', 'hashed', 'wildcard'];

export interface MongoIndexKey {
	field: string;
	type: MongoKeyType;
}

export interface MongoIndexSpec {
	keys: MongoIndexKey[];
	/** Empty: the name mongosh would give it (`status_1_createdAt_-1`). */
	name: string;
	unique: boolean;
	sparse: boolean;
	/** TTL in seconds; null: none. */
	expireAfterSeconds: number | null;
	/** partialFilterExpression in mongosh syntax or JSON; empty: none. */
	partialFilter: string;
	hidden: boolean;
}

export type ValidationLevel = 'strict' | 'moderate' | 'off';
export type ValidationAction = 'error' | 'warn';
export type Granularity = 'seconds' | 'minutes' | 'hours';

export interface MongoValidator {
	/** The validator document (`{ $jsonSchema: … }` or query operators); empty: none. */
	validator: string;
	validationLevel: ValidationLevel;
	validationAction: ValidationAction;
}

export interface MongoCollectionSpec extends MongoValidator {
	name: string;
	kind: 'plain' | 'capped' | 'timeseries';
	/** Capped: maximum size in bytes and, optionally, documents. */
	cappedSize: number | null;
	cappedMax: number | null;
	timeField: string;
	metaField: string;
	granularity: Granularity;
	/** Time series: documents expire after this many seconds; null: never. */
	expireAfterSeconds: number | null;
	/** Collation locale (`de`, `en`, …); empty: none (binary comparison). */
	collationLocale: string;
	collationStrength: number | null;
}

/** What the server can do; DocumentDB only a part of MongoDB. */
export interface MongoFeatures {
	version: string;
	documentdb: boolean;
	capped: boolean;
	timeSeries: boolean;
	collation: boolean;
	validator: boolean;
	hiddenIndexes: boolean;
	wildcard: boolean;
	keyTypes: MongoKeyType[];
}

export interface MongoIndexInfo {
	name: string;
	keys: { field: string; type: string }[];
	primary: boolean;
	unique: boolean;
	sparse: boolean;
	hidden: boolean;
	expireAfterSeconds: number | null;
	partialFilter: string | null;
	/** The other options, in mongosh syntax (weights, collation, 2dsphereIndexVersion, …). */
	other: string | null;
	sizeBytes: number | null;
}

export interface MongoCollectionInfo {
	kind: 'collection' | 'view' | 'timeseries';
	capped: boolean;
	validator: string;
	validationLevel: ValidationLevel;
	validationAction: ValidationAction;
	indexes: MongoIndexInfo[];
}

export type MongoAction =
	| { op: 'createCollection'; schema: string; spec: MongoCollectionSpec }
	| { op: 'createIndex'; schema: string; table: string; spec: MongoIndexSpec }
	| { op: 'dropIndex'; schema: string; table: string; name: string }
	| { op: 'hideIndex'; schema: string; table: string; name: string; hidden: boolean }
	| { op: 'setValidator'; schema: string; table: string; validator: MongoValidator };

export type MongoAdminRequest =
	| { op: 'features' }
	| { op: 'collection'; schema: string; table: string }
	| { op: 'preview'; action: MongoAction }
	/** Runs the action; refused when it would run anything other than `expected` (what the preview showed). */
	| { op: 'apply'; action: MongoAction; expected: string };

export type MongoAdminResponse = { op: 'features'; features: MongoFeatures } | { op: 'collection'; info: MongoCollectionInfo } | { op: 'preview'; command: string } | { op: 'apply'; command: string };

/** `major.minor` of a version string as one number (4.4 → 404); 0 when unknown. */
function versionNumber(version: string): number {
	const m = /(\d+)\.(\d+)/.exec(version);
	return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
}

/**
 * What a server supports: time series from 5.0, hidden indexes from 4.4, wildcard indexes from 4.2.
 * DocumentDB reports the MongoDB version it is compatible with and lacks capped and time series
 * collections, collations, hidden, wildcard and hashed indexes.
 */
export function mongoFeatures(version: string, documentdb: boolean): MongoFeatures {
	const v = versionNumber(version);
	// Unknown versions (no buildInfo rights) get what every supported server has.
	if (documentdb) return { version, documentdb, capped: false, timeSeries: false, collation: false, validator: v >= 500, hiddenIndexes: false, wildcard: false, keyTypes: ['1', '-1', '2dsphere', ...(v >= 500 ? (['text'] as const) : [])] };
	return {
		version,
		documentdb,
		capped: true,
		timeSeries: v >= 500,
		collation: true,
		validator: true,
		hiddenIndexes: v >= 404,
		wildcard: v >= 402,
		keyTypes: ['1', '-1', 'text', '2dsphere', 'hashed', ...(v >= 402 ? (['wildcard'] as const) : [])],
	};
}

/** Problems of a collection name, or null (https://www.mongodb.com/docs/manual/reference/limits/#naming-restrictions). */
export function collectionNameProblem(name: string): string | null {
	if (!name) return 'A name is needed';
	if (name.length > 200) return 'The name is too long (at most 200 characters)';
	if (name.includes('$') || name.includes('\0')) return 'Collection names can not contain $ or null characters';
	if (name.startsWith('system.')) return 'Names starting with "system." are reserved';
	if (name.startsWith('.') || name.endsWith('.')) return 'Collection names can not start or end with a dot';
	return null;
}

/** Problems of a field path in an index or a time series, or null. */
export function fieldProblem(field: string): string | null {
	if (!field) return 'A field is needed';
	if (field.length > 1000) return 'The field name is too long';
	if (field.startsWith('$') || field.includes('\0') || field.includes('.$')) return `Invalid field ${field}`;
	if (field.startsWith('.') || field.endsWith('.') || field.includes('..')) return `Invalid field ${field}`;
	return null;
}
