import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import readXlsxFile, { readSheet } from 'read-excel-file/universal-single-thread';
import type { CellValue } from '../../shared/ipc';
import { IMPORT_DELIMITERS, emptyProfile, profileCell, type FileSample, type ImportEncoding, type ImportFormat, type ParseSettings } from '../../shared/dataImport';

/**
 * Reading import files row by row: CSV / TSV and NDJSON are streamed (any size), JSON arrays and Excel
 * workbooks are read whole (Excel holds at most about a million rows per sheet anyway). Every row comes
 * out as text cells; numbers, dates and booleans of JSON and Excel are written the way a CSV would
 * have them, so the column rules (shared/dataImport) read them all alike.
 */

/** JSON arrays are parsed in one piece; bigger files need NDJSON. */
const MAX_JSON_BYTES = 512 * 1024 * 1024;
const MAX_XLSX_BYTES = 256 * 1024 * 1024;
/** Objects whose keys make the columns (JSON, NDJSON); keys first seen later are left out. */
const KEY_SAMPLE = 1000;
const SAMPLE_BYTES = 256 * 1024;

export class ImportFileError extends Error {}

export function formatOf(path: string, head: string): ImportFormat {
	const ext = extname(path).toLowerCase().slice(1);
	if (ext === 'xlsx') return 'xlsx';
	if (ext === 'ndjson' || ext === 'jsonl') return 'ndjson';
	if (ext === 'json') {
		const text = head.replace(/^\uFEFF/, '').trimStart();
		// One object per line is NDJSON even when the file is called .json.
		if (text.startsWith('{') && /\}\s*\r?\n\s*\{/.test(text)) return 'ndjson';
		return 'json';
	}
	return 'csv';
}

/** BOM first, then whether the start is valid UTF-8; anything else is taken as Windows-1252 (Latin-1). */
export function detectEncoding(bytes: Buffer): ImportEncoding {
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
	// A sequence cut off at the end of the sample is no reason to doubt UTF-8.
	let end = bytes.length;
	for (let i = Math.max(0, end - 3); i < end; i++) if (bytes[i] >= 0xc0) end = i;
	try {
		new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
		return 'utf-8';
	} catch {
		return 'windows-1252';
	}
}

/** Fields of the first lines per candidate delimiter, quotes respected: the one that splits them evenly and most often wins. */
export function detectDelimiter(text: string, quote: string = '"'): string {
	const lines = splitRecords(text, quote).slice(0, 30);
	if (lines.length === 0) return ',';
	let best = ',';
	let bestScore = 0;
	for (const d of IMPORT_DELIMITERS) {
		const counts = lines.map(line => countOutsideQuotes(line, d, quote));
		const first = counts[0];
		if (!first) continue;
		const even = counts.filter(c => c === first).length / counts.length;
		const score = even * first + (even === 1 ? 1000 : 0);
		if (score > bestScore) {
			best = d;
			bestScore = score;
		}
	}
	return best;
}
function countOutsideQuotes(line: string, d: string, quote: string): number {
	let n = 0;
	let quoted = false;
	for (const ch of line) {
		if (quote && ch === quote) quoted = !quoted;
		else if (!quoted && ch === d) n++;
	}
	return n;
}
/** Records of a sample (newlines inside quotes kept); the last, maybe cut off, is dropped when there are others. */
function splitRecords(text: string, quote: string): string[] {
	const out: string[] = [];
	let quoted = false;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote && ch === quote) quoted = !quoted;
		else if (!quoted && ch === '\n') {
			const line = text.slice(start, i).replace(/\r$/, '');
			if (line.trim()) out.push(line);
			start = i + 1;
		}
	}
	const rest = text.slice(start);
	if (rest.trim() && out.length === 0) out.push(rest);
	return out;
}

/** A header names columns: text cells, all different, while the rows below have some numbers or dates where it has words. */
export function looksLikeHeader(rows: CellValue[][]): boolean {
	const [first, ...rest] = rows;
	if (!first?.length) return false;
	const names = first.map(c => (c ?? '').trim());
	if (names.some(n => !n) || new Set(names.map(n => n.toLowerCase())).size !== names.length) return false;
	const numeric = (v: string): boolean => /^[+-]?[\d.,\s]+$/.test(v) || /^\d{1,4}[-./]\d{1,2}[-./]\d{1,4}/.test(v);
	if (names.some(numeric)) return false;
	// A first row exactly like the others (all text, same values) is data; otherwise the usual case: a header.
	return !rest.some(r => r.every((c, i) => (c ?? '').trim() === names[i]));
}

/**
 * CSV records from text chunks: quotes ("" inside quotes is one "), delimiters, CR / LF / CRLF and
 * newlines inside quotes. The state carries over between chunks, so a chunk may end anywhere.
 * `push` returns the records the chunk completed, `end` the last one.
 */
export class CsvParser {
	private field: string = '';
	private record: string[] = [];
	/** 0 at a field's start, 1 in an unquoted field, 2 inside quotes, 3 just after a quote inside quotes. */
	private state: 0 | 1 | 2 | 3 = 0;
	private pendingCr: boolean = false;
	constructor(
		private readonly delimiter: string,
		private readonly quote: string,
	) {}

	push(text: string): string[][] {
		const out: string[][] = [];
		const { delimiter, quote } = this;
		for (let i = 0; i < text.length; i++) {
			const ch = text[i];
			if (this.pendingCr) {
				this.pendingCr = false;
				if (ch === '\n') continue;
			}
			if (this.state === 2) {
				if (ch === quote) this.state = 3;
				else this.field += ch;
				continue;
			}
			if (this.state === 3) {
				// "" is a quote; anything else closes the quotes and is read as outside them.
				if (ch === quote) {
					this.field += quote;
					this.state = 2;
					continue;
				}
				this.state = 1;
			}
			if (ch === delimiter) {
				this.record.push(this.field);
				this.field = '';
				this.state = 0;
			} else if (ch === '\n' || ch === '\r') {
				this.pendingCr = ch === '\r';
				this.record.push(this.field);
				out.push(this.record);
				this.record = [];
				this.field = '';
				this.state = 0;
			} else if (this.state === 0 && quote && ch === quote) this.state = 2;
			else {
				this.field += ch;
				this.state = 1;
			}
		}
		return out;
	}

	end(): string[] | null {
		if (this.state === 0 && this.field === '' && this.record.length === 0) return null;
		this.record.push(this.field);
		const last = this.record;
		this.record = [];
		this.field = '';
		this.state = 0;
		return last;
	}
}

/** Excel and JSON values as the text a CSV would have: ISO dates, `true` / `false`, objects as JSON. */
export function cellText(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime())) return null;
		const iso = value.toISOString();
		// Excel dates have no time zone: read as UTC they are what the sheet shows. Midnight is a plain date.
		return iso.endsWith('T00:00:00.000Z')
			? iso.slice(0, 10)
			: iso
					.slice(0, 23)
					.replace('T', ' ')
					.replace(/\.000$/, '');
	}
	return JSON.stringify(value);
}

/** Unique, non-empty column names: empty ones become column_3, repeated ones name_2. */
export function columnNames(raw: CellValue[], width: number): string[] {
	const used = new Set<string>();
	return Array.from({ length: width }, (_v, i) => {
		const base = (raw[i] ?? '').trim() || `column_${i + 1}`;
		let name = base;
		for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base}_${k}`;
		used.add(name.toLowerCase());
		return name;
	});
}

export interface Source {
	columns: string[];
	rows: AsyncIterable<CellValue[]>;
	/** Bytes read so far (Excel and JSON: the whole file once read). */
	bytes(): number;
	totalBytes: number;
}

/** Records of the file as text cells, the header (if any) not included. */
export async function openSource(path: string, settings: ParseSettings, signal?: AbortSignal): Promise<Source> {
	const { size } = await stat(path);
	switch (settings.format) {
		case 'csv':
			return csvSource(path, size, settings, signal);
		case 'ndjson': {
			let read = 0;
			return objectSource(
				ndjsonRecords(path, settings.encoding, signal, n => (read = n)),
				() => read,
				size,
				settings.header,
			);
		}
		case 'json': {
			if (size > MAX_JSON_BYTES) throw new ImportFileError('This JSON file is too big to read in one piece. Save it as NDJSON (one object per line) instead');
			const parsed = JSON.parse(decode(await readFile(path), settings.encoding)) as unknown;
			const list = Array.isArray(parsed) ? parsed : (Object.values((parsed ?? {}) as Record<string, unknown>).find(Array.isArray) ?? [parsed]);
			return objectSource(arrayRecords(list as unknown[]), () => size, size, settings.header);
		}
		case 'xlsx': {
			if (size > MAX_XLSX_BYTES) throw new ImportFileError('This workbook is too big');
			const rows = await xlsxRows(path, settings.sheet);
			const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
			const header = settings.header && rows.length ? rows.shift()! : [];
			const columns = settings.header ? columnNames(header, width) : columnNames([], width);
			return {
				columns,
				totalBytes: size,
				bytes: () => size,
				rows: (async function* () {
					for (const r of rows) if (r.some(c => c !== null && c !== '')) yield r;
				})(),
			};
		}
	}
}

function decode(bytes: Buffer, encoding: ImportEncoding): string {
	return new TextDecoder(encoding).decode(bytes).replace(/^\uFEFF/, '');
}

/** Text of a file in chunks, decoded as it streams (a character split between two chunks is kept whole). */
async function* textChunks(path: string, encoding: ImportEncoding, signal: AbortSignal | undefined, onBytes: (n: number) => void): AsyncGenerator<string> {
	const decoder = new TextDecoder(encoding);
	let read = 0;
	let first = true;
	const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
	try {
		for await (const chunk of stream as AsyncIterable<Buffer>) {
			if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
			read += chunk.length;
			onBytes(read);
			let text = decoder.decode(chunk, { stream: true });
			if (first) {
				text = text.replace(/^\uFEFF/, '');
				first = false;
			}
			if (text) yield text;
		}
		const rest = decoder.decode();
		if (rest) yield rest;
	} finally {
		stream.destroy();
	}
}

async function csvSource(path: string, size: number, settings: ParseSettings, signal?: AbortSignal): Promise<Source> {
	let read = 0;
	const chunks = textChunks(path, settings.encoding, signal, n => (read = n));
	const parser = new CsvParser(settings.delimiter || ',', settings.quote);
	const records = (async function* (): AsyncGenerator<string[]> {
		for await (const text of chunks) for (const r of parser.push(text)) yield r;
		const last = parser.end();
		if (last) yield last;
	})();
	const skipBlank = (r: string[]): boolean => r.length === 1 && r[0].trim() === '';
	// The first record decides the columns (the header, or how many there are).
	let first: string[] | undefined;
	for (;;) {
		const next = await records.next();
		if (next.done) break;
		if (skipBlank(next.value)) continue;
		first = next.value;
		break;
	}
	const columns = first ? (settings.header ? columnNames(first, first.length) : columnNames([], first.length)) : [];
	const width = columns.length;
	return {
		columns,
		totalBytes: size,
		bytes: () => read,
		rows: (async function* () {
			if (first && !settings.header) yield fit(first, width);
			for await (const r of records) if (!skipBlank(r)) yield fit(r, width);
		})(),
	};
}
/** Rows as wide as the header: missing cells are empty, extra ones are dropped. */
const fit = (r: CellValue[], width: number): CellValue[] => (r.length === width ? r : r.length > width ? r.slice(0, width) : [...r, ...Array<CellValue>(width - r.length).fill('')]);

async function* ndjsonRecords(path: string, encoding: ImportEncoding, signal: AbortSignal | undefined, onBytes: (n: number) => void): AsyncGenerator<unknown> {
	let rest = '';
	let line = 0;
	const parse = (text: string): unknown => {
		line++;
		try {
			return JSON.parse(text);
		} catch {
			throw new ImportFileError(`Line ${line} is not valid JSON`);
		}
	};
	for await (const text of textChunks(path, encoding, signal, onBytes)) {
		const lines = (rest + text).split('\n');
		rest = lines.pop() ?? '';
		for (const l of lines) {
			if (l.trim()) yield parse(l);
			else line++;
		}
	}
	if (rest.trim()) yield parse(rest);
}
async function* arrayRecords(list: unknown[]): AsyncGenerator<unknown> {
	yield* list;
}

/**
 * Objects (keys are columns, from the first KEY_SAMPLE of them) or arrays (positions are columns, the
 * first one the header if asked for). Nested values become JSON text.
 */
async function objectSource(records: AsyncGenerator<unknown>, bytes: () => number, size: number, header: boolean): Promise<Source> {
	const buffered: unknown[] = [];
	for (let i = 0; i < KEY_SAMPLE; i++) {
		const next = await records.next();
		if (next.done) break;
		buffered.push(next.value);
	}
	const arrays = buffered.length > 0 && buffered.every(Array.isArray);
	let columns: string[];
	let toRow: (record: unknown) => CellValue[];
	if (arrays) {
		const width = buffered.reduce<number>((n, r) => Math.max(n, (r as unknown[]).length), 0);
		columns = header && buffered.length ? columnNames((buffered.shift() as unknown[]).map(cellText), width) : columnNames([], width);
		toRow = r => fit((Array.isArray(r) ? r : [r]).map(cellText), width);
	} else {
		const keys: string[] = [];
		const seen = new Set<string>();
		for (const r of buffered)
			if (r && typeof r === 'object' && !Array.isArray(r))
				for (const k of Object.keys(r))
					if (!seen.has(k)) {
						seen.add(k);
						keys.push(k);
					}
		if (!keys.length) keys.push('value');
		columns = keys;
		toRow = r => (r && typeof r === 'object' && !Array.isArray(r) ? keys.map(k => cellText((r as Record<string, unknown>)[k])) : keys.map((_k, i) => (i === 0 ? cellText(r) : null)));
	}
	return {
		columns,
		totalBytes: size,
		bytes,
		rows: (async function* () {
			for (const r of buffered) yield toRow(r);
			for await (const r of records) yield toRow(r);
		})(),
	};
}

export async function xlsxSheets(path: string): Promise<string[]> {
	const sheets = await readXlsxFile(await readFile(path), { parseNumber: (s: string) => s });
	return sheets.map(s => s.sheet);
}

async function xlsxRows(path: string, sheet: string): Promise<CellValue[][]> {
	// Numbers stay as written in the file (no binary rounding of 0.1 and friends).
	const data = await readSheet(await readFile(path), sheet || 1, { parseNumber: (s: string) => s });
	return data.map(row => row.map(cellText));
}

/** First bytes, decoded, for detecting the format, delimiter and header. */
async function head(path: string): Promise<Buffer> {
	const file = await open(path, 'r');
	try {
		const buffer = Buffer.alloc(SAMPLE_BYTES);
		const { bytesRead } = await file.read(buffer, 0, SAMPLE_BYTES, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}

/** How to read the file, guessed from its name and first bytes; Excel also lists its sheets. */
export async function detectSettings(path: string): Promise<{ settings: ParseSettings; sheets: string[] }> {
	const bytes = await head(path);
	const encoding = detectEncoding(bytes);
	const text = new TextDecoder(encoding).decode(bytes).replace(/^\uFEFF/, '');
	const format = formatOf(path, text);
	const settings: ParseSettings = { format, encoding, delimiter: ',', quote: '"', header: true, sheet: '' };
	if (format === 'xlsx') {
		const sheets = await xlsxSheets(path);
		settings.sheet = sheets[0] ?? '';
		settings.encoding = 'utf-8';
		const rows = (await xlsxRows(path, settings.sheet)).slice(0, 20);
		settings.header = looksLikeHeader(rows);
		return { settings, sheets };
	}
	if (format === 'csv') {
		const ext = extname(path).toLowerCase();
		settings.delimiter = ext === '.tsv' || ext === '.tab' ? '\t' : detectDelimiter(text);
		const parser = new CsvParser(settings.delimiter, settings.quote);
		settings.header = looksLikeHeader(parser.push(text).slice(0, 20));
	}
	return { settings, sheets: [] };
}

/** Preview rows and column profiles over the first `profileRows` rows. */
export async function sample(path: string, settings: ParseSettings, previewRows: number = 100, profileRows: number = 20_000): Promise<FileSample> {
	const source = await openSource(path, settings);
	const profiles = source.columns.map(() => emptyProfile());
	const rows: CellValue[][] = [];
	let profiled = 0;
	let complete = true;
	const iterator = source.rows[Symbol.asyncIterator]();
	for (;;) {
		const next = await iterator.next();
		if (next.done) break;
		if (profiled >= profileRows) {
			complete = false;
			await iterator.return?.(undefined);
			break;
		}
		const row = next.value;
		if (rows.length < previewRows) rows.push(row);
		row.forEach((v, i) => profiles[i] && profileCell(profiles[i], v));
		profiled++;
	}
	return { columns: source.columns, rows, profiled, complete, profiles };
}

export const fileName = (path: string): string => basename(path);
