import type { ConcreteFormat } from './valueFormats';

/**
 * The way back from a decoded value: the edited text written in the format it was read as.
 * Text, JSON, hex and bit dumps, PHP serialize, MessagePack and the compressions around them can be
 * written again; Java and pickle objects and raw Protobuf cannot (they would lose classes,
 * references and field types), so those stay read-only.
 */
export const WRITABLE: readonly ConcreteFormat[] = ['text', 'json', 'hex', 'binary', 'php', 'msgpack', 'gzip', 'deflate', 'deflateRaw', 'brotli', 'int64', 'float64'];
export const writable = (formats: ConcreteFormat[]): boolean => formats.length > 0 && formats.every(f => WRITABLE.includes(f));

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The stored value for new bytes: text when they are text, `\\x…` hex otherwise (as cells are shown). */
export function cellOf(bytes: Uint8Array): string {
	try {
		const text = utf8.decode(bytes);
		// eslint-disable-next-line no-control-regex
		if (!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return text;
	} catch {
		// binary
	}
	return `\\x${[...bytes].map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

/** `text` (as the decoder showed it) written as `formats`, as a stored value. */
export async function encode(text: string, formats: ConcreteFormat[]): Promise<string> {
	return cellOf(await encodeBytes(text, formats));
}

async function encodeBytes(text: string, formats: ConcreteFormat[]): Promise<Uint8Array> {
	const [format, ...inner] = formats;
	switch (format) {
		case 'text':
			return new TextEncoder().encode(text);
		case 'json':
			return new TextEncoder().encode(JSON.stringify(JSON.parse(text)));
		case 'hex':
			return fromDump(text, /^[0-9a-f]{2}$/i, 16);
		case 'binary':
			return fromDump(text, /^[01]{8}$/, 2);
		case 'php':
			return new TextEncoder().encode(writePhp(JSON.parse(text)));
		case 'msgpack':
			return writeMsgpack(JSON.parse(text));
		case 'int64':
		case 'float64': {
			const out = new Uint8Array(8);
			const view = new DataView(out.buffer);
			const t = text.trim();
			if (format === 'int64') {
				if (!/^-?\d+$/.test(t)) throw new Error('Not a whole number');
				const n = BigInt(t);
				if (n < -(2n ** 63n) || n >= 2n ** 63n) throw new Error('Out of the 64-bit range');
				view.setBigInt64(0, n);
			} else {
				if (!t || !Number.isFinite(Number(t))) throw new Error('Not a number');
				view.setFloat64(0, Number(t));
			}
			return out;
		}
		case 'brotli':
			return window.api.app.brotli('compress', await encodeBytes(text, inner));
		case 'gzip':
		case 'deflate':
		case 'deflateRaw':
			return compress(await encodeBytes(text, inner), format === 'deflateRaw' ? 'deflate-raw' : format);
		default:
			throw new Error(`${format} cannot be written back`);
	}
}

async function compress(bytes: Uint8Array, kind: CompressionFormat): Promise<Uint8Array> {
	const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream(kind));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * The bytes of an edited dump: per line the offset (optional), the bytes (hex pairs or 8 bits)
 * and the `|ascii|` column (ignored). A cut dump (`… more bytes`) would lose the rest: refused.
 */
function fromDump(text: string, unit: RegExp, radix: number): Uint8Array {
	if (/^… /m.test(text)) throw new Error('The value is too long to be edited as a dump');
	const out: number[] = [];
	for (const raw of text.split('\n')) {
		const line = raw.replace(/\|.*$/, '').trim();
		if (!line) continue;
		const words = line.split(/\s+/);
		// The offset: 8 hex digits in front (a bit group is 8 digits too, but only of 0 and 1).
		if (words.length > 1 && /^[0-9a-f]{8}$/i.test(words[0]) && (radix === 16 || /[2-9a-f]/i.test(words[0]))) words.shift();
		else if (words.length > 1 && radix === 2 && /^[01]{8}$/.test(words[0]) && words[0] === lineOffset(out.length)) words.shift();
		for (const word of words) {
			if (!unit.test(word)) throw new Error(`Not a byte: "${word}"`);
			out.push(parseInt(word, radix));
		}
	}
	return Uint8Array.from(out);
}
const lineOffset = (n: number): string => n.toString(16).padStart(8, '0');

// ---- PHP serialize ----

const byteLength = (s: string): number => new TextEncoder().encode(s).length;
const phpString = (s: string): string => `s:${byteLength(s)}:"${s}";`;
const phpKey = (k: string | number): string => (typeof k === 'number' || /^(?:0|-?[1-9]\d*)$/.test(k) ? `i:${k};` : phpString(k));

export function writePhp(value: unknown, depth: number = 0): string {
	if (depth > 100) throw new Error('Nested too deeply');
	if (value === null || value === undefined) return 'N;';
	if (typeof value === 'boolean') return `b:${value ? 1 : 0};`;
	if (typeof value === 'number') return Number.isInteger(value) ? `i:${value};` : `d:${value};`;
	if (typeof value === 'string') return phpString(value);
	if (Array.isArray(value)) return `a:${value.length}:{${value.map((v, i) => `i:${i};${writePhp(v, depth + 1)}`).join('')}}`;
	const obj = value as Record<string, unknown>;
	if (typeof obj['@enum'] === 'string') return `E:${byteLength(obj['@enum'])}:"${obj['@enum']}";`;
	if (typeof obj['@reference'] === 'number') return `r:${obj['@reference']};`;
	if (typeof obj['@class'] === 'string' && typeof obj['@serialized'] === 'string') return `C:${byteLength(obj['@class'])}:"${obj['@class']}":${byteLength(obj['@serialized'])}:{${obj['@serialized']}}`;
	const entries = Object.entries(obj).filter(([k]) => k !== '@class');
	const body = entries.map(([k, v]) => phpKey(k) + writePhp(v, depth + 1)).join('');
	// Properties come back public: the decoder dropped the private/protected markers.
	if (typeof obj['@class'] === 'string') return `O:${byteLength(obj['@class'])}:"${obj['@class']}":${entries.length}:{${body}}`;
	return `a:${entries.length}:{${body}}`;
}

// ---- MessagePack ----

class Writer {
	private chunks: number[] = [];
	u8(...bytes: number[]): void {
		this.chunks.push(...bytes);
	}
	num(kind: 'u16' | 'u32' | 'i8' | 'i16' | 'i32' | 'f64', n: number): void {
		const size = { u16: 2, u32: 4, i8: 1, i16: 2, i32: 4, f64: 8 }[kind];
		const view = new DataView(new ArrayBuffer(size));
		if (kind === 'u16') view.setUint16(0, n);
		else if (kind === 'u32') view.setUint32(0, n);
		else if (kind === 'i8') view.setInt8(0, n);
		else if (kind === 'i16') view.setInt16(0, n);
		else if (kind === 'i32') view.setInt32(0, n);
		else view.setFloat64(0, n);
		this.u8(...new Uint8Array(view.buffer));
	}
	big(n: bigint): void {
		const view = new DataView(new ArrayBuffer(8));
		if (n < 0n) view.setBigInt64(0, n);
		else view.setBigUint64(0, n);
		this.u8(n < 0n ? 0xd3 : 0xcf, ...new Uint8Array(view.buffer));
	}
	bytes(): Uint8Array {
		return Uint8Array.from(this.chunks);
	}
}

const HEX = /^\\x(?:[0-9a-f]{2})+$/i;
const hexBytes = (s: string): number[] => (s.slice(2).match(/../g) ?? []).map(h => parseInt(h, 16));

export function writeMsgpack(value: unknown): Uint8Array {
	const w = new Writer();
	msgpackValue(w, value, 0);
	return w.bytes();
}

function msgpackLength(w: Writer, n: number, fix: number, fixMax: number, codes: [number, number, number]): void {
	if (n <= fixMax && fix >= 0) w.u8(fix | n);
	else if (n < 0x100 && codes[0] >= 0) w.u8(codes[0], n);
	else if (n < 0x10000) {
		w.u8(codes[1]);
		w.num('u16', n);
	} else {
		w.u8(codes[2]);
		w.num('u32', n);
	}
}

function msgpackValue(w: Writer, value: unknown, depth: number): void {
	if (depth > 100) throw new Error('Nested too deeply');
	if (value === null || value === undefined) return w.u8(0xc0);
	if (value === false) return w.u8(0xc2);
	if (value === true) return w.u8(0xc3);
	if (typeof value === 'number') {
		if (!Number.isInteger(value)) {
			w.u8(0xcb);
			return w.num('f64', value);
		}
		if (value >= 0 && value <= 0x7f) return w.u8(value);
		if (value < 0 && value >= -32) return w.u8(value + 0x100);
		if (value >= 0 && value <= 0xffffffff) {
			if (value < 0x100) return w.u8(0xcc, value);
			if (value < 0x10000) return (w.u8(0xcd), w.num('u16', value));
			return (w.u8(0xce), w.num('u32', value));
		}
		if (value >= -0x80000000 && value < 0) {
			if (value >= -0x80) return (w.u8(0xd0), w.num('i8', value));
			if (value >= -0x8000) return (w.u8(0xd1), w.num('i16', value));
			return (w.u8(0xd2), w.num('i32', value));
		}
		return w.big(BigInt(value));
	}
	if (typeof value === 'string') {
		// `\x…` was binary (bin), as the decoder shows it.
		if (HEX.test(value)) {
			const bytes = hexBytes(value);
			msgpackLength(w, bytes.length, -1, -1, [0xc4, 0xc5, 0xc6]);
			return w.u8(...bytes);
		}
		const bytes = new TextEncoder().encode(value);
		msgpackLength(w, bytes.length, 0xa0, 31, [0xd9, 0xda, 0xdb]);
		return w.u8(...bytes);
	}
	if (Array.isArray(value)) {
		msgpackLength(w, value.length, 0x90, 15, [-1, 0xdc, 0xdd]);
		return value.forEach(v => msgpackValue(w, v, depth + 1));
	}
	const obj = value as Record<string, unknown>;
	if (typeof obj['@ext'] === 'number' && Object.keys(obj).length === 2 && typeof obj.data === 'string' && HEX.test(obj.data)) {
		const data = hexBytes(obj.data);
		const fixed: Record<number, number> = { 1: 0xd4, 2: 0xd5, 4: 0xd6, 8: 0xd7, 16: 0xd8 };
		if (fixed[data.length]) w.u8(fixed[data.length]);
		else msgpackLength(w, data.length, -1, -1, [0xc7, 0xc8, 0xc9]);
		return w.u8(obj['@ext'] & 0xff, ...data);
	}
	const entries = Object.entries(obj);
	msgpackLength(w, entries.length, 0x80, 15, [-1, 0xde, 0xdf]);
	for (const [k, v] of entries) {
		msgpackValue(w, k, depth + 1);
		msgpackValue(w, v, depth + 1);
	}
}
