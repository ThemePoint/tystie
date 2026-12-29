import type { CellValue } from './ipc';
import { baseOf, type PlatformId } from './platforms';

/**
 * "Delete with dependent rows" and "update a key everywhere": main follows the foreign keys that point
 * at a table (recursively), counts the rows they reach with real queries and plans the statements,
 * children before parents. The renderer shows the plan in a tab and asks main to run exactly it.
 */

/** Platforms whose foreign keys tystie can follow for this. */
export const CASCADE_ENGINES: readonly PlatformId[] = ['postgres', 'mysql', 'sqlserver', 'sqlite'];
/** Their foreign keys read and delete like their base's (TiDB enforces them since 6.6, SingleStore has none). */
const CASCADE_VARIANTS: readonly PlatformId[] = ['yugabytedb', 'tidb', 'planetscale', 'libsql'];
export const supportsCascade = (engine: PlatformId): boolean => CASCADE_ENGINES.includes(baseOf(engine)) || CASCADE_VARIANTS.includes(engine);

/** Most levels of referencing tables followed; deeper chains are refused. */
export const MAX_CASCADE_DEPTH = 10;
/** Most dependent rows in one plan; more are refused. */
export const MAX_CASCADE_ROWS = 10_000;
/** Rows of the starting table at once. */
export const MAX_CASCADE_KEYS = 1000;

/** ON DELETE / ON UPDATE of a foreign key. */
export type FkAction = 'cascade' | 'restrict' | 'noAction' | 'setNull' | 'setDefault';

/** One foreign key: `childColumns` of the child table point at `parentColumns` of the parent table. */
export interface FkEdge {
	/** `childSchema.childTable.name`, unique in the database. */
	id: string;
	name: string;
	childSchema: string;
	childTable: string;
	childColumns: string[];
	parentSchema: string;
	parentTable: string;
	parentColumns: string[];
	onDelete: FkAction;
	onUpdate: FkAction;
	/** PostgreSQL: DEFERRABLE (SET CONSTRAINTS … DEFERRED works). */
	deferrable: boolean;
	/** Every child column may be NULL (the reference can be detached). */
	nullable: boolean;
}

/** What happens to the rows reached over one foreign key when deleting (`default`: ON DELETE SET DEFAULT does it). */
export type DeleteChoice = 'delete' | 'null' | 'default';

/** Row keys: primary-key column → value, as the grid shows them. */
export type RowKey = Record<string, CellValue>;

export type CascadeRequest =
	| { op: 'plan' | 'apply'; kind: 'delete'; schema: string; table: string; keys: RowKey[]; choices: Record<string, DeleteChoice>; expected?: string[] }
	| { op: 'plan' | 'apply'; kind: 'updateKey'; schema: string; table: string; key: RowKey; values: RowKey; expected?: string[] };

/** What happens to the rows of one group. */
export type GroupAction =
	/** Deleted by tystie (children first). */
	| 'delete'
	/** The reference is set to NULL by tystie. */
	| 'null'
	/** ON DELETE SET NULL / SET DEFAULT: the database sets it when the parent goes. */
	| 'dbNull'
	| 'dbDefault'
	/** The key columns are updated by tystie. */
	| 'update'
	/** ON UPDATE CASCADE: the database updates them. */
	| 'cascaded'
	/** Copied with the new key, children moved over, the old row deleted. */
	| 'copy';

/** The rows reached over one foreign key (or the starting rows, without `edge`). */
export interface CascadeGroup {
	schema: string;
	table: string;
	/** 0: the starting table. */
	depth: number;
	edge?: Pick<FkEdge, 'id' | 'name' | 'childColumns' | 'parentSchema' | 'parentTable' | 'parentColumns' | 'onDelete' | 'onUpdate' | 'nullable'>;
	/** Rows reached over this key (some may be reached over another key too). */
	rows: number;
	action: GroupAction;
	/** Delete plans: what the user can pick for this key. */
	choices?: DeleteChoice[];
	/** Key update: columns that get a new value (old → new). */
	changes?: { column: string; from: CellValue; to: CellValue }[];
	/** A few of the rows, every column. */
	sample: { columns: string[]; rows: CellValue[][] };
}

/** One statement of the plan, with its values written in (for showing; main runs it with bind parameters). */
export interface CascadeStatement {
	sql: string;
	/** Rows it must change, else everything is rolled back; null: not checked (settings, inserts by copy). */
	rows: number | null;
}

/** Why there is no plan (translated by the renderer: `rowCascade.refused.<code>`). */
export interface CascadeRefusal {
	code: 'tooDeep' | 'tooManyRows' | 'tooManyKeys' | 'noPrimaryKey' | 'noRows' | 'rowMissing' | 'nothingChanged' | 'nullKey' | 'keyExists' | 'dataCycle' | 'uniqueConflict' | 'notDeferrable' | 'identity' | 'manyPaths' | 'notReferenced';
	/** Table, constraint, numbers, … for the message. */
	values: Record<string, string | number>;
}

/** Key updates: how the new key reaches the referencing rows. */
export type KeyStrategy = 'cascade' | 'deferred' | 'copy';

export interface CascadePlan {
	kind: 'delete' | 'updateKey';
	groups: CascadeGroup[];
	statements: CascadeStatement[];
	/** Distinct rows changed per table (`schema.table` → n), the starting table included. */
	totals: { schema: string; table: string; rows: number; action: 'delete' | 'update' | 'null' }[];
	strategy?: KeyStrategy;
	/** Runs in one transaction (false: this route can not hold one). */
	transactional: boolean;
	/** Hints for the preview (translated: `rowCascade.notes.<code>`). */
	notes: { code: 'copyTriggers' | 'cascadeExplicit' | 'deferred' | 'sqliteDefer' | 'identityInsert' | 'dataCycle'; values?: Record<string, string | number> }[];
	refusal?: CascadeRefusal;
}

export type CascadeResponse = { op: 'plan'; plan: CascadePlan } | { op: 'apply'; plan: CascadePlan; changed: number };
