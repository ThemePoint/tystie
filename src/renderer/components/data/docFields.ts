import type { DocField } from '../../../shared/documents';

/**
 * A document's top-level fields as the document panel edits them: scalars as plain text with their
 * BSON type, anything else (objects, arrays, Binary, Timestamp …) as mongosh source. Written back as
 * one mongosh document, so no type is lost.
 */
export const FIELD_KINDS = ['string', 'int', 'double', 'long', 'decimal', 'bool', 'date', 'objectId', 'null', 'code'] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export interface FieldDraft {
	/** Stable across renames, for v-for. */
	uid: number;
	key: string;
	kind: FieldKind;
	text: string;
}

let uids = 0;
const inner = (source: string, fn: string): string | null => {
	const m = new RegExp(`^${fn}\\((['"])(.*)\\1\\)$`).exec(source.trim());
	return m ? m[2] : null;
};

export function draftOf(field: DocField): FieldDraft {
	const base = { uid: ++uids, key: field.key };
	const s = field.source;
	switch (field.type) {
		case 'string':
			try {
				return { ...base, kind: 'string', text: JSON.parse(s) as string };
			} catch {
				break;
			}
		case 'int':
		case 'double':
		case 'bool':
			return { ...base, kind: field.type, text: s };
		case 'null':
			return { ...base, kind: 'null', text: '' };
		case 'long':
		case 'decimal':
		case 'date':
		case 'objectId': {
			const fn = { long: 'NumberLong', decimal: 'NumberDecimal', date: 'ISODate', objectId: 'ObjectId' }[field.type];
			const value = inner(s, fn);
			if (value !== null) return { ...base, kind: field.type, text: value };
			break;
		}
	}
	return { ...base, kind: 'code', text: s };
}

export const newDraft = (): FieldDraft => ({ uid: ++uids, key: '', kind: 'string', text: '' });

/** A new ObjectId as MongoDB makes them: seconds since 1970, 5 random bytes, a 3-byte counter. */
let counter = Math.floor(Math.random() * 0xffffff);
export function newObjectId(): string {
	const hex = (n: number, bytes: number): string => n.toString(16).padStart(bytes * 2, '0');
	const random = Array.from(crypto.getRandomValues(new Uint8Array(5)), b => hex(b, 1)).join('');
	counter = (counter + 1) % 0x1000000;
	return hex(Math.floor(Date.now() / 1000), 4) + random + hex(counter, 3);
}
/** Firestore's own ids: 20 letters and digits. */
const firestoreId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(20)), b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]).join('');
/**
 * The id a new document starts with (removable: then the server assigns one). MongoDB: an ObjectId as
 * `_id`. Firestore: the document id as `_id` (not stored as a field). Cosmos DB: the item's `id`.
 */
export const idDraft = (dialect?: string): FieldDraft =>
	dialect === 'cosmos'
		? { uid: ++uids, key: 'id', kind: 'string', text: crypto.randomUUID() }
		: dialect === 'firestore'
			? { uid: ++uids, key: '_id', kind: 'string', text: firestoreId() }
			: { uid: ++uids, key: '_id', kind: 'objectId', text: newObjectId() };
/** The field that names a document: `id` in Cosmos DB, `_id` elsewhere. */
export const idKeyOf = (dialect: string): string => (dialect === 'cosmos' ? 'id' : '_id');
/** What the cards call a document's id. */
export const idLabelOf = (dialect: string): string => (dialect === 'mongodb' ? '_id' : 'id');

type Literal = { ok: true; source: string } | { ok: false; error: 'number' | 'whole' | 'date' | 'objectId' | 'bool' | 'empty' };

/** The value in mongosh syntax, or why it is not valid for its kind. */
export function literalOf(d: FieldDraft): Literal {
	const t = d.text.trim();
	const quoted = (fn: string, v: string): string => `${fn}('${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}')`;
	switch (d.kind) {
		case 'string':
			return { ok: true, source: JSON.stringify(d.text) };
		case 'int':
		case 'long':
			if (!/^-?\d+$/.test(t)) return { ok: false, error: 'whole' };
			return { ok: true, source: d.kind === 'long' ? quoted('NumberLong', t) : t };
		case 'double':
			if (t === '' || !Number.isFinite(Number(t))) return { ok: false, error: 'number' };
			return { ok: true, source: t };
		case 'decimal':
			if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) return { ok: false, error: 'number' };
			return { ok: true, source: quoted('NumberDecimal', t) };
		case 'bool':
			if (t !== 'true' && t !== 'false') return { ok: false, error: 'bool' };
			return { ok: true, source: t };
		case 'date': {
			const d2 = new Date(t);
			if (!t || Number.isNaN(d2.getTime())) return { ok: false, error: 'date' };
			return { ok: true, source: quoted('ISODate', d2.toISOString()) };
		}
		case 'objectId':
			if (!/^[0-9a-f]{24}$/i.test(t)) return { ok: false, error: 'objectId' };
			return { ok: true, source: quoted('ObjectId', t.toLowerCase()) };
		case 'null':
			return { ok: true, source: 'null' };
		case 'code':
			return t ? { ok: true, source: d.text } : { ok: false, error: 'empty' };
	}
}

/** Another kind for a field: the text is carried over where it still makes sense. */
export function retype(d: FieldDraft, kind: FieldKind): void {
	if (kind === d.kind) return;
	const before = literalOf(d);
	if (kind === 'code') d.text = before.ok ? before.source : d.text;
	else if (kind === 'bool') d.text = d.text.trim() === 'false' ? 'false' : 'true';
	else if (kind === 'null') d.text = '';
	else if (kind === 'date' && !d.text.trim()) d.text = new Date().toISOString();
	d.kind = kind;
}

const keyOf = (k: string): string => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

/** The fields as one mongosh document (null with the problems while any field is invalid). */
export function compose(drafts: FieldDraft[]): string | null {
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const d of drafts) {
		if (!d.key || seen.has(d.key)) return null;
		seen.add(d.key);
		const value = literalOf(d);
		if (!value.ok) return null;
		lines.push(`  ${keyOf(d.key)}: ${value.source.replace(/\n/g, '\n  ')}`);
	}
	return lines.length ? `{\n${lines.join(',\n')}\n}` : '{}';
}

/** Why a key cannot be saved: empty, or used twice. */
export function keyProblem(drafts: FieldDraft[], d: FieldDraft): 'empty' | 'duplicate' | null {
	if (!d.key.trim()) return 'empty';
	return drafts.some(o => o !== d && o.key === d.key) ? 'duplicate' : null;
}

/** A short one-line preview of a field (gallery cards). */
export function previewOf(field: DocField): string {
	const d = draftOf(field);
	if (d.kind === 'code') return field.source.replace(/\s+/g, ' ');
	if (d.kind === 'null') return 'null';
	return d.text;
}
