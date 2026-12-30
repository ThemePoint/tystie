/**
 * Serialized values made readable: what apps store in Redis strings (and in bytea / blob columns).
 * Only reads; the stored value is never changed. Binary cells arrive as `\x` + hex (see
 * main/drivers/redis), text cells as their UTF-8 bytes.
 */

export const VALUE_FORMATS = ['auto', 'text', 'hex', 'json', 'binary', 'msgpack', 'php', 'java', 'pickle', 'brotli', 'gzip', 'deflate', 'deflateRaw', 'protobuf', 'int64', 'float64'] as const;
/** Compressions: what they hold is read on as its own format. */
export const COMPRESSIONS = ['gzip', 'deflate', 'deflateRaw', 'brotli'] as const;
type Compression = (typeof COMPRESSIONS)[number];
export type ValueFormat = (typeof VALUE_FORMATS)[number];
/** A format that was detected or picked (never `auto`). */
export type ConcreteFormat = Exclude<ValueFormat, 'auto'>;

export interface Decoded {
	/** What the bytes were read as; gzip names what was inside too (`['gzip', 'json']`). */
	formats: ConcreteFormat[];
	text: string;
	language: 'json' | 'text';
}

/** Control characters other than tab, line feed and carriage return: the text is really binary. */
const hasControlChars = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
	}
	return false;
};
const utf8 = new TextDecoder('utf-8', { fatal: true });
const lenientUtf8 = new TextDecoder('utf-8');

/** The bytes a cell stands for. */
export function bytesOf(value: string): Uint8Array {
	if (/^\\x(?:[0-9a-f]{2})*$/i.test(value) && value.length > 2) {
		const hex = value.slice(2);
		const out = new Uint8Array(hex.length / 2);
		for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
		return out;
	}
	return new TextEncoder().encode(value);
}

const isBinaryCell = (value: string): boolean => /^\\x(?:[0-9a-f]{2})+$/i.test(value);

// ---- detection ----

/** The format a value most likely has; `text` when nothing more specific fits. */
export function detect(bytes: Uint8Array): ConcreteFormat {
	if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip';
	if (bytes.length >= 2 && bytes[0] === 0x78 && [0x01, 0x5e, 0x9c, 0xda].includes(bytes[1])) return 'deflate';
	if (bytes.length >= 4 && bytes[0] === 0xac && bytes[1] === 0xed && bytes[2] === 0x00 && bytes[3] === 0x05) return 'java';
	if (bytes.length >= 3 && bytes[0] === 0x80 && bytes[1] >= 2 && bytes[1] <= 5 && bytes[bytes.length - 1] === 0x2e) return 'pickle';
	let text: string | undefined;
	try {
		text = utf8.decode(bytes);
	} catch {
		text = undefined;
	}
	if (text !== undefined) {
		const t = text.trim();
		if (/^[[{]/.test(t) && attempt(() => JSON.parse(t))) return 'json';
		if (/^(?:[aO]:\d+:|s:\d+:"|i:-?\d+;$|d:-?[\d.eE+-]+;$|b:[01];$|N;$)/.test(t) && attempt(() => parsePhp(t))) return 'php';
	}
	// Eight bytes that are not text: a big-endian number (HBase and Bigtable counters, Java's writeLong / writeDouble).
	if (bytes.length === 8 && (text === undefined || hasControlChars(text))) {
		const number = eightBytes(bytes);
		if (number) return number;
	}
	// MessagePack only as a container that reads to the last byte (text would match too often otherwise).
	if (bytes.length > 0 && ((bytes[0] >= 0x80 && bytes[0] <= 0x9f) || (bytes[0] >= 0xdc && bytes[0] <= 0xdf)) && attempt(() => readMsgpack(bytes))) return 'msgpack';
	return text === undefined || hasControlChars(text) ? 'hex' : 'text';
}

/**
 * Which number eight bytes most likely are: int64 when the value is small (its top two bytes all 0
 * or all 1, as counters are), float64 when it reads as an ordinary double, null when neither looks sane.
 */
export function eightBytes(bytes: Uint8Array): 'int64' | 'float64' | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
	if ((bytes[0] === 0 && bytes[1] === 0) || (bytes[0] === 0xff && bytes[1] === 0xff)) return 'int64';
	const f = view.getFloat64(0);
	return Number.isFinite(f) && (f === 0 || (Math.abs(f) >= 1e-9 && Math.abs(f) < 1e18)) ? 'float64' : null;
}

function attempt(work: () => unknown): boolean {
	try {
		work();
		return true;
	} catch {
		return false;
	}
}

/** Whether a value is worth a decoded view: binary, or serialized in a known format other than JSON. */
export function decodable(value: string | null | undefined): boolean {
	if (!value) return false;
	if (isBinaryCell(value)) return true;
	if (value.length < 4) return false;
	const format = detect(bytesOf(value));
	return format !== 'text' && format !== 'json';
}

// ---- decoding ----

/** Reads a value as a format (`auto`: as detected). Throws when the bytes are not that format. */
export async function decode(value: string, format: ValueFormat): Promise<Decoded> {
	return decodeBytes(bytesOf(value), format, 0);
}

async function decodeBytes(bytes: Uint8Array, format: ValueFormat, depth: number): Promise<Decoded> {
	const chosen: ConcreteFormat = format === 'auto' ? detect(bytes) : format;
	const json = (value: unknown): Decoded => ({ formats: [chosen], text: JSON.stringify(value, jsonReplacer, 2), language: 'json' });
	switch (chosen) {
		case 'text':
			return { formats: [chosen], text: lenientUtf8.decode(bytes), language: 'text' };
		case 'json':
			return json(JSON.parse(utf8.decode(bytes)));
		case 'hex':
			return { formats: [chosen], text: hexDump(bytes), language: 'text' };
		case 'binary':
			return { formats: [chosen], text: binaryDump(bytes), language: 'text' };
		case 'protobuf':
			return json(readProtobuf(bytes));
		case 'msgpack':
			return json(readMsgpack(bytes));
		case 'php':
			return json(parsePhp(utf8.decode(bytes)));
		case 'java':
			return json(readJava(bytes));
		case 'pickle':
			return json(readPickle(bytes));
		case 'int64':
		case 'float64': {
			if (bytes.length !== 8) throw new Error(`${bytes.length} bytes, a 64-bit number has 8`);
			const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
			return { formats: [chosen], text: chosen === 'int64' ? view.getBigInt64(0).toString() : String(view.getFloat64(0)), language: 'text' };
		}
		default: {
			const inner = await inflate(bytes, chosen);
			// What was compressed, read as whatever it is (once: no zip bombs within zip bombs).
			const content = depth < 1 ? await decodeBytes(inner, 'auto', depth + 1) : { formats: ['hex' as const], text: hexDump(inner), language: 'text' as const };
			return { ...content, formats: [chosen, ...content.formats] };
		}
	}
}

/** Bigints (64-bit numbers) as text, bytes as hex. */
function jsonReplacer(_key: string, value: unknown): unknown {
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Uint8Array) return `\\x${[...value].map(b => b.toString(16).padStart(2, '0')).join('')}`;
	return value;
}

/** Inflated size at most (a bigger value is cut, not read into memory whole). */
const MAX_INFLATED = 16 * 1024 * 1024;

async function inflate(bytes: Uint8Array, format: Compression): Promise<Uint8Array> {
	// Brotli is not in the renderer's DecompressionStream: Node's zlib does it (and caps the size itself).
	if (format === 'brotli') return window.api.app.brotli('decompress', bytes);
	const kind = format === 'deflateRaw' ? 'deflate-raw' : format;
	const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream(kind));
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
		size += value.length;
		if (size > MAX_INFLATED) {
			await reader.cancel();
			break;
		}
	}
	const out = new Uint8Array(Math.min(size, MAX_INFLATED));
	let at = 0;
	for (const part of parts) {
		out.set(part.subarray(0, out.length - at), at);
		at += part.length;
		if (at >= out.length) break;
	}
	return out;
}

/** Shown in a dump at most: more is cut (and the dump cannot be written back). */
export const DUMP_HEX_MAX = 65_536;
export const DUMP_BINARY_MAX = 8_192;

/** `00000000  01001000 01100101 …  |He..|`, 8 bytes a line as bits (the first 8 KiB). */
export function binaryDump(bytes: Uint8Array): string {
	const lines: string[] = [];
	const shown = Math.min(bytes.length, DUMP_BINARY_MAX);
	for (let at = 0; at < shown; at += 8) {
		const row = bytes.subarray(at, Math.min(at + 8, shown));
		const bits = [...row].map(b => b.toString(2).padStart(8, '0')).join(' ');
		const ascii = [...row].map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
		lines.push(`${at.toString(16).padStart(8, '0')}  ${bits.padEnd(71)}  |${ascii}|`);
	}
	if (bytes.length > shown) lines.push(`… ${(bytes.length - shown).toLocaleString()} more bytes`);
	return lines.join('\n');
}

/** `00000000  1f 8b 08 00 …  |....|`, 16 bytes a line (the first 64 KiB). */
export function hexDump(bytes: Uint8Array): string {
	const lines: string[] = [];
	const shown = Math.min(bytes.length, DUMP_HEX_MAX);
	for (let at = 0; at < shown; at += 16) {
		const row = bytes.subarray(at, Math.min(at + 16, shown));
		const hex = [...row].map(b => b.toString(16).padStart(2, '0'));
		const left = hex.slice(0, 8).join(' ');
		const right = hex.slice(8).join(' ');
		const ascii = [...row].map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
		lines.push(`${at.toString(16).padStart(8, '0')}  ${left.padEnd(23)}  ${right.padEnd(23)}  |${ascii}|`);
	}
	if (bytes.length > shown) lines.push(`… ${(bytes.length - shown).toLocaleString()} more bytes`);
	return lines.join('\n');
}

// ---- byte reader ----

class Reader {
	at: number = 0;
	private readonly view: DataView;
	constructor(readonly bytes: Uint8Array) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	need(n: number): void {
		if (this.at + n > this.bytes.length) throw new Error('Unexpected end of data');
	}
	u8(): number {
		this.need(1);
		return this.bytes[this.at++];
	}
	take(n: number): Uint8Array {
		this.need(n);
		const out = this.bytes.subarray(this.at, this.at + n);
		this.at += n;
		return out;
	}
	num(kind: 'u16' | 'u32' | 'i8' | 'i16' | 'i32' | 'f32' | 'f64', little: boolean = false): number {
		const size = { u16: 2, u32: 4, i8: 1, i16: 2, i32: 4, f32: 4, f64: 8 }[kind];
		this.need(size);
		const at = this.at;
		this.at += size;
		switch (kind) {
			case 'u16':
				return this.view.getUint16(at, little);
			case 'u32':
				return this.view.getUint32(at, little);
			case 'i8':
				return this.view.getInt8(at);
			case 'i16':
				return this.view.getInt16(at, little);
			case 'i32':
				return this.view.getInt32(at, little);
			case 'f32':
				return this.view.getFloat32(at, little);
			case 'f64':
				return this.view.getFloat64(at, little);
		}
	}
	big(signed: boolean, little: boolean = false): bigint | number {
		this.need(8);
		const value = signed ? this.view.getBigInt64(this.at, little) : this.view.getBigUint64(this.at, little);
		this.at += 8;
		// Exact numbers stay numbers.
		return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
	}
	text(n: number): string {
		return lenientUtf8.decode(this.take(n));
	}
	get done(): boolean {
		return this.at >= this.bytes.length;
	}
}

// ---- MessagePack ----

export function readMsgpack(bytes: Uint8Array): unknown {
	const r = new Reader(bytes);
	const value = msgpackValue(r, 0);
	if (!r.done) throw new Error('Trailing bytes after the MessagePack value');
	return value;
}

function msgpackValue(r: Reader, depth: number): unknown {
	if (depth > 100) throw new Error('Nested too deeply');
	const b = r.u8();
	const array = (n: number): unknown[] => Array.from({ length: n }, () => msgpackValue(r, depth + 1));
	const map = (n: number): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (let i = 0; i < n; i++) {
			const key = msgpackValue(r, depth + 1);
			out[typeof key === 'string' ? key : JSON.stringify(key, jsonReplacer)] = msgpackValue(r, depth + 1);
		}
		return out;
	};
	const ext = (n: number): unknown => {
		const type = r.num('i8');
		const data = r.take(n);
		// Type -1: timestamp.
		if (type === -1) {
			const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
			if (n === 4) return new Date(v.getUint32(0) * 1000).toISOString();
			if (n === 8) {
				const hi = v.getUint32(0);
				return new Date(((hi & 0x3) * 2 ** 32 + v.getUint32(4)) * 1000 + Math.floor(hi / 4 / 1e6)).toISOString();
			}
		}
		return { '@ext': type, data };
	};
	if (b <= 0x7f) return b;
	if (b <= 0x8f) return map(b & 0x0f);
	if (b <= 0x9f) return array(b & 0x0f);
	if (b <= 0xbf) return r.text(b & 0x1f);
	if (b >= 0xe0) return b - 0x100;
	switch (b) {
		case 0xc0:
			return null;
		case 0xc2:
			return false;
		case 0xc3:
			return true;
		case 0xc4:
			return r.take(r.u8());
		case 0xc5:
			return r.take(r.num('u16'));
		case 0xc6:
			return r.take(r.num('u32'));
		case 0xc7:
			return ext(r.u8());
		case 0xc8:
			return ext(r.num('u16'));
		case 0xc9:
			return ext(r.num('u32'));
		case 0xca:
			return r.num('f32');
		case 0xcb:
			return r.num('f64');
		case 0xcc:
			return r.u8();
		case 0xcd:
			return r.num('u16');
		case 0xce:
			return r.num('u32');
		case 0xcf:
			return r.big(false);
		case 0xd0:
			return r.num('i8');
		case 0xd1:
			return r.num('i16');
		case 0xd2:
			return r.num('i32');
		case 0xd3:
			return r.big(true);
		case 0xd4:
			return ext(1);
		case 0xd5:
			return ext(2);
		case 0xd6:
			return ext(4);
		case 0xd7:
			return ext(8);
		case 0xd8:
			return ext(16);
		case 0xd9:
			return r.text(r.u8());
		case 0xda:
			return r.text(r.num('u16'));
		case 0xdb:
			return r.text(r.num('u32'));
		case 0xdc:
			return array(r.num('u16'));
		case 0xdd:
			return array(r.num('u32'));
		case 0xde:
			return map(r.num('u16'));
		case 0xdf:
			return map(r.num('u32'));
		default:
			throw new Error(`Not MessagePack (byte 0x${b.toString(16)})`);
	}
}

// ---- PHP serialize() ----

export function parsePhp(source: string): unknown {
	// Lengths count bytes, so the reading is done on UTF-8 bytes.
	const r = new Reader(new TextEncoder().encode(source));
	const value = phpValue(r, 0);
	if (!r.done) throw new Error('Trailing text after the PHP value');
	return value;
}

function phpValue(r: Reader, depth: number): unknown {
	if (depth > 100) throw new Error('Nested too deeply');
	const until = (stop: string): string => {
		const start = r.at;
		while (r.bytes[r.at] !== stop.charCodeAt(0)) {
			if (r.done) throw new Error('Unexpected end of PHP value');
			r.at++;
		}
		const text = lenientUtf8.decode(r.bytes.subarray(start, r.at));
		r.at++;
		return text;
	};
	const expect = (text: string): void => {
		for (const ch of text) if (r.u8() !== ch.charCodeAt(0)) throw new Error(`Expected "${text}" in PHP value`);
	};
	const str = (): string => {
		const n = Number(until(':'));
		expect('"');
		const text = r.text(n);
		expect('"');
		return text;
	};
	const entries = (n: number): [unknown, unknown][] => {
		expect('{');
		const out: [unknown, unknown][] = [];
		for (let i = 0; i < n; i++) out.push([phpValue(r, depth + 1), phpValue(r, depth + 1)]);
		expect('}');
		return out;
	};
	const kind = String.fromCharCode(r.u8());
	if (kind === 'N') {
		expect(';');
		return null;
	}
	expect(':');
	switch (kind) {
		case 'b':
			return until(';') === '1';
		case 'i': {
			const n = until(';');
			return Number.isSafeInteger(Number(n)) ? Number(n) : n;
		}
		case 'd': {
			const n = until(';');
			return n === 'INF' ? 'INF' : n === '-INF' ? '-INF' : n === 'NAN' ? 'NAN' : Number(n);
		}
		case 's': {
			const text = str();
			expect(';');
			return text;
		}
		case 'a': {
			const list = entries(Number(until(':')));
			// 0, 1, 2, …: a list; otherwise an object.
			return list.every(([k], i) => k === i) ? list.map(([, v]) => v) : Object.fromEntries(list.map(([k, v]) => [String(k), v]));
		}
		case 'O': {
			const name = str();
			expect(':');
			const fields = entries(Number(until(':')));
			// Private and protected properties carry \0Class\0 / \0*\0 before their name.
			return { '@class': name, ...Object.fromEntries(fields.map(([k, v]) => [String(k).replace(/^\0[^\0]*\0/, ''), v])) };
		}
		case 'C': {
			const name = str();
			expect(':');
			const n = Number(until(':'));
			expect('{');
			const data = r.text(n);
			expect('}');
			return { '@class': name, '@serialized': data };
		}
		case 'E': {
			const text = str();
			expect(';');
			return { '@enum': text };
		}
		case 'r':
		case 'R':
			return { '@reference': Number(until(';')) };
		default:
			throw new Error(`Not a PHP value ("${kind}")`);
	}
}

// ---- Java object serialization ----

interface JavaClass {
	name: string;
	flags: number;
	fields: { type: string; name: string }[];
	parent?: JavaClass;
}

export function readJava(bytes: Uint8Array): unknown {
	const r = new Reader(bytes);
	if (r.num('u16') !== 0xaced || r.num('u16') !== 5) throw new Error('Not Java serialization');
	const handles: unknown[] = [];
	const contents: unknown[] = [];
	while (!r.done) contents.push(javaContent(r, handles, 0));
	return contents.length === 1 ? contents[0] : contents;
}

function javaUtf(r: Reader): string {
	return r.text(r.num('u16'));
}

function javaContent(r: Reader, handles: unknown[], depth: number): unknown {
	if (depth > 100) throw new Error('Nested too deeply');
	const tc = r.u8();
	switch (tc) {
		case 0x70:
			return null;
		case 0x71: {
			const handle = r.num('u32') - 0x7e0000;
			const target = handles[handle];
			// Classes and repeated strings are shown again; objects as a reference (they may be cyclic).
			return typeof target === 'string' || (target && typeof target === 'object' && 'fields' in target) ? target : { '@ref': handle };
		}
		case 0x74: {
			const s = javaUtf(r);
			handles.push(s);
			return s;
		}
		case 0x7c: {
			const s = r.text(Number(r.big(false)));
			handles.push(s);
			return s;
		}
		case 0x72:
		case 0x7d:
			return javaClassDesc(r, handles, depth, tc);
		case 0x76: {
			const desc = javaContent(r, handles, depth + 1) as JavaClass | null;
			const value = { '@class': `class ${desc?.name ?? '?'}` };
			handles.push(value);
			return value;
		}
		case 0x75: {
			const desc = javaContent(r, handles, depth + 1) as JavaClass;
			const out: unknown[] = [];
			handles.push(out);
			const n = r.num('u32');
			const type = desc.name.charAt(1);
			for (let i = 0; i < n; i++) out.push(javaField(r, type, handles, depth));
			// byte[] reads better as text when it is text.
			if (type === 'B') return { '@class': desc.name, value: bytesValue(Uint8Array.from(out as number[], b => b & 0xff)) };
			return out;
		}
		case 0x7e: {
			const desc = javaContent(r, handles, depth + 1) as JavaClass;
			const value: Record<string, unknown> = { '@enum': desc?.name };
			handles.push(value);
			value.value = javaContent(r, handles, depth + 1);
			return value;
		}
		case 0x73: {
			const desc = javaContent(r, handles, depth + 1) as JavaClass;
			const object: Record<string, unknown> = { '@class': desc?.name };
			handles.push(object);
			// Superclass data first.
			const chain: JavaClass[] = [];
			for (let c: JavaClass | undefined = desc; c; c = c.parent) chain.unshift(c);
			for (const c of chain) {
				if (c.flags & 0x04 && !(c.flags & 0x08)) {
					// Externalizable in the old format: unreadable without the class.
					throw new Error(`${c.name} is Externalizable (protocol 1)`);
				}
				if (c.flags & 0x02) for (const f of c.fields) object[f.name] = javaField(r, f.type, handles, depth);
				if (c.flags & 0x01 || c.flags & 0x04) {
					// writeObject / writeExternal: extra data until the end marker.
					const extra = javaAnnotation(r, handles, depth);
					if (extra.length) object[chain.length > 1 ? `@data(${c.name})` : '@data'] = extra;
				}
			}
			return object;
		}
		case 0x77:
			return bytesValue(r.take(r.u8()));
		case 0x7a:
			return bytesValue(r.take(r.num('u32')));
		case 0x79:
			handles.length = 0;
			return javaContent(r, handles, depth);
		default:
			throw new Error(`Unknown Java serialization element 0x${tc.toString(16)}`);
	}
}

function javaClassDesc(r: Reader, handles: unknown[], depth: number, tc: number): JavaClass {
	if (tc === 0x7d) {
		// A proxy class: its interfaces.
		const desc: JavaClass = { name: '', flags: 0x02, fields: [] };
		handles.push(desc);
		const n = r.num('u32');
		desc.name = `Proxy(${Array.from({ length: n }, () => javaUtf(r)).join(', ')})`;
		javaAnnotation(r, handles, depth);
		desc.parent = (javaContent(r, handles, depth + 1) as JavaClass | null) ?? undefined;
		return desc;
	}
	const desc: JavaClass = { name: javaUtf(r), flags: 0, fields: [] };
	r.take(8); // serialVersionUID
	handles.push(desc);
	desc.flags = r.u8();
	const n = r.num('u16');
	for (let i = 0; i < n; i++) {
		const type = String.fromCharCode(r.u8());
		const name = javaUtf(r);
		if (type === 'L' || type === '[') javaContent(r, handles, depth + 1);
		desc.fields.push({ type, name });
	}
	javaAnnotation(r, handles, depth);
	desc.parent = (javaContent(r, handles, depth + 1) as JavaClass | null) ?? undefined;
	return desc;
}

/** Contents up to TC_ENDBLOCKDATA. */
function javaAnnotation(r: Reader, handles: unknown[], depth: number): unknown[] {
	const out: unknown[] = [];
	while (r.bytes[r.at] !== 0x78) {
		if (r.done) throw new Error('Unexpected end of Java data');
		out.push(javaContent(r, handles, depth + 1));
	}
	r.at++;
	return out;
}

function javaField(r: Reader, type: string, handles: unknown[], depth: number): unknown {
	switch (type) {
		case 'B':
			return r.num('i8');
		case 'C':
			return String.fromCharCode(r.num('u16'));
		case 'D':
			return r.num('f64');
		case 'F':
			return r.num('f32');
		case 'I':
			return r.num('i32');
		case 'J':
			return r.big(true);
		case 'S':
			return r.num('i16');
		case 'Z':
			return r.u8() !== 0;
		default:
			return javaContent(r, handles, depth + 1);
	}
}

/** Bytes as text when they are text, else as hex. */
function bytesValue(bytes: Uint8Array): unknown {
	try {
		const text = utf8.decode(bytes);
		if (!hasControlChars(text)) return text;
	} catch {
		// binary
	}
	return bytes;
}

// ---- Python pickle ----

const MARK = Symbol('mark');

export function readPickle(bytes: Uint8Array): unknown {
	const r = new Reader(bytes);
	const stack: unknown[] = [];
	const memo = new Map<number, unknown>();
	const pop = (): unknown => {
		if (!stack.length) throw new Error('Pickle stack is empty');
		return stack.pop();
	};
	const popMark = (): unknown[] => {
		const at = stack.lastIndexOf(MARK);
		if (at < 0) throw new Error('Pickle MARK missing');
		const items = stack.splice(at);
		return items.slice(1);
	};
	const top = (): unknown => stack[stack.length - 1];
	const line = (): string => {
		const start = r.at;
		while (r.bytes[r.at] !== 0x0a) {
			if (r.done) throw new Error('Unexpected end of pickle');
			r.at++;
		}
		return lenientUtf8.decode(r.bytes.subarray(start, r.at++));
	};
	const setItems = (target: unknown, items: unknown[]): void => {
		if (target instanceof Map) for (let i = 0; i + 1 < items.length; i += 2) target.set(items[i], items[i + 1]);
	};
	const long = (data: Uint8Array): number | bigint => {
		let n = 0n;
		for (let i = data.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(data[i]);
		if (data.length && data[data.length - 1] & 0x80) n -= 1n << BigInt(data.length * 8);
		return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
	};
	for (let steps = 0; steps < 1_000_000; steps++) {
		const op = r.u8();
		switch (op) {
			case 0x80: // PROTO
				r.u8();
				break;
			case 0x95: // FRAME
				r.take(8);
				break;
			case 0x2e: // STOP
				return plainPickle(pop(), 0);
			case 0x28: // MARK
				stack.push(MARK);
				break;
			case 0x7d: // EMPTY_DICT
				stack.push(new Map());
				break;
			case 0x5d: // EMPTY_LIST
				stack.push([]);
				break;
			case 0x29: // EMPTY_TUPLE
				stack.push([]);
				break;
			case 0x8f: // EMPTY_SET
				stack.push(new Set());
				break;
			case 0x64: // DICT
				stack.push(
					((items: unknown[]) => {
						const m = new Map();
						setItems(m, items);
						return m;
					})(popMark()),
				);
				break;
			case 0x6c: // LIST
			case 0x74: // TUPLE
				stack.push(popMark());
				break;
			case 0x91: // FROZENSET
				stack.push(new Set(popMark()));
				break;
			case 0x85:
				stack.push([pop()]);
				break;
			case 0x86: {
				const b = pop();
				stack.push([pop(), b]);
				break;
			}
			case 0x87: {
				const c = pop();
				const b = pop();
				stack.push([pop(), b, c]);
				break;
			}
			case 0x73: {
				// SETITEM
				const v = pop();
				const k = pop();
				setItems(top(), [k, v]);
				break;
			}
			case 0x75: {
				// SETITEMS
				const items = popMark();
				setItems(top(), items);
				break;
			}
			case 0x61: {
				// APPEND
				const v = pop();
				(top() as unknown[]).push(v);
				break;
			}
			case 0x65: {
				// APPENDS
				const items = popMark();
				(top() as unknown[]).push(...items);
				break;
			}
			case 0x90: {
				// ADDITEMS
				const items = popMark();
				for (const i of items) (top() as Set<unknown>).add(i);
				break;
			}
			case 0x4a: // BININT
				stack.push(r.num('i32', true));
				break;
			case 0x4b: // BININT1
				stack.push(r.u8());
				break;
			case 0x4d: // BININT2
				stack.push(r.num('u16', true));
				break;
			case 0x8a: // LONG1
				stack.push(long(r.take(r.u8())));
				break;
			case 0x8b: // LONG4
				stack.push(long(r.take(r.num('u32', true))));
				break;
			case 0x47: // BINFLOAT
				stack.push(r.num('f64'));
				break;
			case 0x49: {
				// INT (text): also True/False in protocol 0
				const t = line();
				stack.push(t === '01' ? true : t === '00' ? false : Number(t));
				break;
			}
			case 0x4c: // LONG (text)
				stack.push(line().replace(/L$/, ''));
				break;
			case 0x46: // FLOAT (text)
				stack.push(Number(line()));
				break;
			case 0x8c: // SHORT_BINUNICODE
				stack.push(r.text(r.u8()));
				break;
			case 0x58: // BINUNICODE
				stack.push(r.text(r.num('u32', true)));
				break;
			case 0x8d: // BINUNICODE8
				stack.push(r.text(Number(r.big(false, true))));
				break;
			case 0x56: // UNICODE (text)
				stack.push(line());
				break;
			case 0x53: // STRING (text, quoted)
				stack.push(line().replace(/^(['"])(.*)\1$/, '$2'));
				break;
			case 0x55: // SHORT_BINSTRING
				stack.push(bytesValue(r.take(r.u8())));
				break;
			case 0x54: // BINSTRING
				stack.push(bytesValue(r.take(r.num('u32', true))));
				break;
			case 0x43: // SHORT_BINBYTES
				stack.push(bytesValue(r.take(r.u8())));
				break;
			case 0x42: // BINBYTES
				stack.push(bytesValue(r.take(r.num('u32', true))));
				break;
			case 0x8e: // BINBYTES8
			case 0x96: // BYTEARRAY8
				stack.push(bytesValue(r.take(Number(r.big(false, true)))));
				break;
			case 0x4e: // NONE
				stack.push(null);
				break;
			case 0x88:
				stack.push(true);
				break;
			case 0x89:
				stack.push(false);
				break;
			case 0x94: // MEMOIZE
				memo.set(memo.size, top());
				break;
			case 0x70: // PUT
				memo.set(Number(line()), top());
				break;
			case 0x71: // BINPUT
				memo.set(r.u8(), top());
				break;
			case 0x72: // LONG_BINPUT
				memo.set(r.num('u32', true), top());
				break;
			case 0x67: // GET
				stack.push(memo.get(Number(line())));
				break;
			case 0x68: // BINGET
				stack.push(memo.get(r.u8()));
				break;
			case 0x6a: // LONG_BINGET
				stack.push(memo.get(r.num('u32', true)));
				break;
			case 0x63: {
				// GLOBAL
				const module = line();
				stack.push({ '@class': `${module}.${line()}` });
				break;
			}
			case 0x93: {
				// STACK_GLOBAL
				const name = pop();
				stack.push({ '@class': `${String(pop())}.${String(name)}` });
				break;
			}
			case 0x52: // REDUCE
			case 0x81: {
				// NEWOBJ: an object is shown as its class and arguments.
				const args = pop();
				const cls = pop() as { '@class'?: string };
				stack.push(reduced(cls, args));
				break;
			}
			case 0x92: {
				// NEWOBJ_EX
				const kwargs = pop();
				const args = pop();
				const cls = pop() as { '@class'?: string };
				stack.push({ ...reduced(cls, args), '@kwargs': kwargs });
				break;
			}
			case 0x62: {
				// BUILD: the object's state (its __dict__)
				const state = pop();
				const object = top();
				if (object && typeof object === 'object' && !Array.isArray(object) && !(object instanceof Map)) Object.assign(object, { '@state': state });
				break;
			}
			case 0x30: // POP
				pop();
				break;
			case 0x31: // POP_MARK
				popMark();
				break;
			case 0x32: // DUP
				stack.push(top());
				break;
			default:
				throw new Error(`Unsupported pickle opcode 0x${op.toString(16)}`);
		}
	}
	throw new Error('Pickle too long');
}

/** Well-known classes read as their value; others as class and arguments. */
function reduced(cls: { '@class'?: string }, args: unknown): Record<string, unknown> {
	const name = cls?.['@class'] ?? '?';
	const list = Array.isArray(args) ? args : [args];
	// Protocol 2 writes sets and bytes as calls.
	if (/^(__builtin__|builtins)\.(set|frozenset)$/.test(name)) return (Array.isArray(list[0]) ? list[0] : []) as unknown as Record<string, unknown>;
	if (name === '_codecs.encode' && typeof list[0] === 'string') return list[0] as unknown as Record<string, unknown>;
	if (name === 'decimal.Decimal' && typeof list[0] === 'string') return { '@class': name, value: list[0] };
	return { '@class': name, '@args': list };
}

/** Maps and sets as JSON objects and arrays. */
function plainPickle(value: unknown, depth: number): unknown {
	if (depth > 100) return '…';
	if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [typeof k === 'string' ? k : JSON.stringify(plainPickle(k, depth + 1), jsonReplacer), plainPickle(v, depth + 1)]));
	if (value instanceof Set) return [...value].map(v => plainPickle(v, depth + 1));
	if (Array.isArray(value)) return value.map(v => plainPickle(v, depth + 1));
	if (value && typeof value === 'object' && !(value instanceof Uint8Array)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainPickle(v, depth + 1)]));
	return value;
}

// ---- Protocol Buffers, without a schema ----

/**
 * The wire format read raw (like `protoc --decode_raw`): field numbers as keys, repeated fields as lists.
 * Length-delimited fields are text when they read as text, else a nested message when they read
 * as one to the last byte, else bytes. 64-bit values that do not fit a JS number come as text.
 */
export function readProtobuf(bytes: Uint8Array): unknown {
	return protoMessage(new Reader(bytes), bytes.length, 0);
}

function protoVarint(r: Reader): bigint {
	let value = 0n;
	for (let shift = 0n; shift < 70n; shift += 7n) {
		const b = r.u8();
		value |= BigInt(b & 0x7f) << shift;
		if (!(b & 0x80)) return value;
	}
	throw new Error('Varint too long');
}
const protoNumber = (n: bigint): number | string => (n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n.toString());

function protoMessage(r: Reader, end: number, depth: number): Record<string, unknown> {
	if (depth > 50) throw new Error('Nested too deeply');
	const out: Record<string, unknown> = {};
	// A field seen again becomes a list of its values.
	const repeated = new Set<string>();
	const add = (field: number, value: unknown): void => {
		const key = String(field);
		if (!(key in out)) out[key] = value;
		else if (repeated.has(key)) (out[key] as unknown[]).push(value);
		else {
			out[key] = [out[key], value];
			repeated.add(key);
		}
	};
	while (r.at < end) {
		const key = protoVarint(r);
		const field = Number(key >> 3n);
		const wire = Number(key & 7n);
		if (field < 1 || field > 536_870_911) throw new Error(`Invalid field number ${field}`);
		switch (wire) {
			case 0:
				add(field, protoNumber(protoVarint(r)));
				break;
			case 1: {
				r.need(8);
				const v = new DataView(r.bytes.buffer, r.bytes.byteOffset + r.at, 8);
				r.at += 8;
				add(field, protoNumber(v.getBigUint64(0, true)));
				break;
			}
			case 2: {
				const n = Number(protoVarint(r));
				r.need(n);
				const chunk = r.bytes.subarray(r.at, r.at + n);
				r.at += n;
				add(field, protoBytes(chunk, depth));
				break;
			}
			case 5: {
				r.need(4);
				const v = new DataView(r.bytes.buffer, r.bytes.byteOffset + r.at, 4);
				r.at += 4;
				add(field, v.getUint32(0, true));
				break;
			}
			default:
				throw new Error(`Unsupported wire type ${wire}`);
		}
	}
	if (r.at !== end) throw new Error('Field runs past the message');
	return out;
}

function protoBytes(chunk: Uint8Array, depth: number): unknown {
	if (chunk.length === 0) return '';
	try {
		const text = utf8.decode(chunk);
		if (!hasControlChars(text)) return text;
	} catch {
		// not text
	}
	try {
		return protoMessage(new Reader(chunk), chunk.length, depth + 1);
	} catch {
		return chunk;
	}
}
