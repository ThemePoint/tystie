import { BIGTABLE_OPS, BT_FAMILY, BT_LIST_MAX, BT_VALUE_MAX, type BigtableRequest } from '../../shared/bigtable';

/**
 * Checks what the renderer sends to Bigtable's row browser (see shared/bigtable) before main acts on
 * it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
/** Row keys are at most 4 KiB (as hex: twice that, and the `\x`). */
const rowKey = (v: unknown): v is string => text(v, 8194) && v.length > 0;
const name = (v: unknown): v is string => text(v, 200) && /^[-_.a-zA-Z0-9]+$/.test(v);
const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
/** Epoch microseconds up to the year 9999. */
const micros = (v: unknown): boolean => v === null || whole(v, 0, 253_402_300_799_000_000);

export function checkBigtableRequest(request: unknown): BigtableRequest {
	const r = request as BigtableRequest | null;
	if (!r || typeof r !== 'object' || !(BIGTABLE_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	if (r.op === 'overview') return r;
	if (!name(r.instance) || !name(r.table)) throw new Error('Unknown table');
	switch (r.op) {
		case 'rows':
			if (!r.range || !text(r.range.prefix, 8194) || !text(r.range.start, 8194) || !text(r.range.end, 8194)) throw new Error('Unknown key range');
			if (r.after !== null && !rowKey(r.after)) throw new Error('Unknown key');
			if (!whole(r.limit, 1, BT_LIST_MAX)) throw new Error('Unknown limit');
			break;
		case 'row':
			if (!rowKey(r.key) || !whole(r.versions, 1, 100)) throw new Error('Unknown row');
			break;
		case 'families':
			break;
		case 'count':
			if (!text(r.prefix, 8194)) throw new Error('Unknown prefix');
			break;
		case 'setCell':
		case 'deleteCells':
			if (!rowKey(r.key)) throw new Error('Enter a row key');
			if (!text(r.family, 64) || !BT_FAMILY.test(r.family)) throw new Error('Pick a column family');
			if (!text(r.qualifier, 32_770)) throw new Error('The qualifier is too long');
			if (!micros(r.timestamp)) throw new Error('Unknown timestamp');
			if (r.op === 'setCell' && (typeof r.value !== 'string' || r.value.length > BT_VALUE_MAX * 2 + 2)) throw new Error('The value is too large');
			break;
		case 'deleteRow':
			if (!rowKey(r.key)) throw new Error('Unknown row');
			break;
		case 'deletePrefix':
			if (!text(r.prefix, 8194) || !whole(r.expected, 0, Number.MAX_SAFE_INTEGER)) throw new Error('Deleting needs a prefix and the counted rows');
			break;
	}
	return r;
}
