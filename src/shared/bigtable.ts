/**
 * Google Cloud Bigtable's row browser (renderer/components/bigtable, main/drivers/bigtable). The
 * explorer's schemas are instances, their tables Bigtable tables (with the column families as a note).
 * A table opens in the browser: rows by key prefix or key range, one row's cells (family:qualifier,
 * timestamp, value), setting and deleting cells, deleting rows, and deleting every row of a prefix
 * after counting them. Row keys, qualifiers and values travel like table cells: UTF-8 text, or `\x` +
 * hex when the bytes are not text (see btText / btBytes).
 */

/** Rows a list returns at most at once (more come with `after`). */
export const BT_LIST_MAX = 500;
/** Rows counted at most before a count says "at least". */
export const BT_COUNT_MAX = 1_000_000;
/** Bytes of one cell value sent to the window at most. */
export const BT_VALUE_MAX = 1024 * 1024;
/** Cells of one row read at most. */
export const BT_ROW_CELLS_MAX = 5000;
/** Versions per column a row read asks for (older ones are shown on demand, per column). */
export const BT_ROW_VERSIONS = 100;

export interface BtFamily {
	name: string;
	/** The garbage collection rule as cbt writes it (`max 3 versions`, `max age 30d`, `never`), for tooltips and DDL. */
	gcRule: string;
	/** The rule's parts for the UI: versions kept at most and the age at most (seconds); `join` when both count. null: not part of it. */
	gc: { versions: number | null; ageSeconds: number | null; join: 'and' | 'or' | null; complex: boolean };
}

/** A row in the list: its key and what it holds (latest version of each column). */
export interface BtRowSummary {
	key: string;
	columns: number;
	families: string[];
	/** Newest cell timestamp, epoch microseconds; null when the row has no timestamped cell. */
	latest: number | null;
}

export interface BtCell {
	family: string;
	qualifier: string;
	/** Epoch microseconds (Bigtable's own unit). */
	timestamp: number;
	value: string;
	bytes: number;
	/** Only the first BT_VALUE_MAX bytes were sent. */
	truncated: boolean;
	labels?: string[];
}

export interface BtRow {
	key: string;
	/** Column by column, newest version first. */
	cells: BtCell[];
	/** More than BT_ROW_CELLS_MAX cells: the rest was not read. */
	capped: boolean;
}

export interface BtCluster {
	id: string;
	location: string;
	state: string;
	/** Nodes serving now. */
	nodes: number;
	storage: string;
	/** Autoscaling limits and CPU target, when it scales on its own. */
	autoscaling: { min: number; max: number; cpuTarget: number | null } | null;
}

export interface BtInstanceInfo {
	id: string;
	displayName: string;
	state: string;
	type: string;
	clusters: BtCluster[];
	tables: number;
	/** Why the instance details could not be read (the emulator has no instance admin API). */
	error?: string;
}

export interface BtAttention {
	kind: 'clusterNotReady' | 'instanceNotReady' | 'atMaxNodes' | 'noFamilies' | 'development' | 'unreadable';
	tone: 'danger' | 'warn' | 'quiet';
	detail: string;
}

export interface BtOverview {
	emulator: boolean;
	project: string;
	instances: BtInstanceInfo[];
	attention: BtAttention[];
}

/** Which rows: a key prefix, or a key range (start inclusive, end exclusive); both empty: every row. */
export interface BtRange {
	prefix: string;
	start: string;
	end: string;
}

export type BigtableRequest =
	/** `after`: the last key of the page before (exclusive), for the next page. */
	| { op: 'rows'; instance: string; table: string; range: BtRange; after: string | null; limit: number }
	| { op: 'row'; instance: string; table: string; key: string; versions: number }
	| { op: 'families'; instance: string; table: string }
	| { op: 'count'; instance: string; table: string; prefix: string }
	/** `timestamp`: epoch microseconds; null: the server's time. */
	| { op: 'setCell'; instance: string; table: string; key: string; family: string; qualifier: string; value: string; timestamp: number | null }
	/** One version (`timestamp`), or every version of the column (null). */
	| { op: 'deleteCells'; instance: string; table: string; key: string; family: string; qualifier: string; timestamp: number | null }
	| { op: 'deleteRow'; instance: string; table: string; key: string }
	/** Deletes every row of `prefix` ('' : the whole table); refused when more rows are there than `expected` (counted before asking). */
	| { op: 'deletePrefix'; instance: string; table: string; prefix: string; expected: number }
	| { op: 'overview' };

export const BIGTABLE_OPS = ['rows', 'row', 'families', 'count', 'setCell', 'deleteCells', 'deleteRow', 'deletePrefix', 'overview'] as const;
export const BIGTABLE_WRITES: readonly BigtableRequest['op'][] = ['setCell', 'deleteCells', 'deleteRow', 'deletePrefix'];

export type BigtableResponse =
	| { op: 'rows'; rows: BtRowSummary[]; more: boolean; families: BtFamily[] }
	| { op: 'row'; row: BtRow | null }
	| { op: 'families'; families: BtFamily[] }
	| { op: 'count'; count: number; capped: boolean }
	| { op: 'deletePrefix'; deleted: number }
	| { op: 'overview'; overview: BtOverview }
	| { op: 'done' };

const HEX = /^\\x(?:[0-9a-fA-F]{2})*$/;

/** Bytes as text: UTF-8 when they are printable text, else `\x` + hex. */
export function btText(bytes: Uint8Array): string {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return `\\x${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
	}
	// Control characters other than tab and newlines, or text that reads like hex itself: as hex.
	// eslint-disable-next-line no-control-regex
	if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || HEX.test(text)) return `\\x${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
	return text;
}

/** Text from btText (or typed) as bytes: `\x` + hex is binary, anything else UTF-8. */
export function btBytes(text: string): Uint8Array {
	if (HEX.test(text)) {
		const out = new Uint8Array((text.length - 2) / 2);
		for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(2 + i * 2, 4 + i * 2), 16);
		return out;
	}
	return new TextEncoder().encode(text);
}

/** Family names: letters, digits, `_`, `-` and `.`, up to 64. */
export const BT_FAMILY = /^[-_.a-zA-Z0-9]{1,64}$/;
