import { ref, watch } from 'vue';
import type { CellValue } from '../../../shared/ipc';
import { isVectorType, looksLikeVectors } from '../../../shared/vectors';

/** How a column's values are shown: the type decides font, alignment and formatting. */
export type CellKind = 'text' | 'number' | 'id' | 'time' | 'bool' | 'json' | 'vector';

/** What the grid knows about a column beyond its name (only tables have it). */
export interface ColumnMeta {
	type?: string;
	pk?: boolean;
	fk?: boolean;
	/** Allowed values (enum): edited with a select. */
	options?: string[];
}

const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;
const TIME = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([+-]\d{2}(:?\d{2})?|Z)?$/;
/** UUIDs, cuids, hashes: long tokens without spaces that are read character by character. */
const ID = /^(?=.*\d)[0-9a-z_-]{16,}$/i;
const BOOL_VALUES = /^(t|f|true|false)$/i;

function kindOfType(type: string): CellKind | null {
	if (isVectorType(type)) return 'vector';
	const t = type.toLowerCase();
	if (/^(bool|boolean|bit)$|tinyint\(1\)/.test(t)) return 'bool';
	if (/json/.test(t)) return 'json';
	if (/uuid|uniqueidentifier/.test(t)) return 'id';
	if (/timestamp|datetime|^date$|^time/.test(t)) return 'time';
	if (/int|numeric|decimal|real|double|float|money|serial/.test(t)) return 'number';
	return null;
}

/** Kind of a column from its type, else from its first values. */
export function kindOf(values: CellValue[], meta?: ColumnMeta): CellKind {
	const fromType = meta?.type ? kindOfType(meta.type) : null;
	if (fromType) return fromType;
	const sample = values.filter((v): v is string => v !== null && v !== undefined && v !== '').slice(0, 50);
	if (sample.length === 0) return 'text';
	if (sample.every(v => NUMBER.test(v))) return 'number';
	if (sample.every(v => TIME.test(v))) return 'time';
	if (sample.every(v => BOOL_VALUES.test(v)) && meta?.type !== undefined) return 'bool';
	if (looksLikeVectors(sample.slice(0, 10))) return 'vector';
	if (sample.every(v => /^[[{]/.test(v.trim()) && isJson(v))) return 'json';
	if (sample.every(v => ID.test(v))) return 'id';
	return 'text';
}

function isJson(value: string): boolean {
	try {
		JSON.parse(value);
		return true;
	} catch {
		return false;
	}
}

/** Date and time of a timestamp, shown in two tones. */
export function splitTime(value: string): { date: string; time: string } {
	const match = /^(\d{4}-\d{2}-\d{2})[ T](.*)$/.exec(value);
	return match ? { date: match[1], time: match[2] } : { date: value, time: '' };
}

export const isTrue = (value: string): boolean => /^(t|true|1|yes)$/i.test(value);

/** Pretty JSON for the record view; the value itself when it is not JSON. */
export function prettyJson(value: string): string {
	try {
		return JSON.stringify(JSON.parse(value), null, 2);
	} catch {
		return value;
	}
}

/** Row density, kept across windows and restarts (a display preference, nothing sensitive). */
export const compact = ref<boolean>(localStorage.getItem('querynook.gridCompact') === '1');
watch(compact, value => localStorage.setItem('querynook.gridCompact', value ? '1' : '0'));
