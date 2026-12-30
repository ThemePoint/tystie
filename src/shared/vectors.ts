/**
 * Embedding vectors as grid values: pgvector's `vector` / `halfvec` (`[0.1,0.2,…]`) and `sparsevec`
 * (`{1:0.5,3:0.2}/8`), and the vectors of the vector databases (Qdrant, Weaviate, Milvus, Chroma), which
 * their drivers write as JSON arrays. Cells show the dimensions and the first values, the record panel the
 * whole list, copied as a JSON array.
 */

/** Column types that hold vectors: pgvector's types (`vector(8)`, `public.halfvec`) and the vector databases' own (`vector[8]`, `float_vector(8)`). */
const VECTOR_TYPE = /^(?:[\w]+\.)?(vector|halfvec|sparsevec|float_vector|float16_vector|bfloat16_vector|binary_vector|sparse_float_vector|int8_vector)\b(?!\s*\[\s*\])/i;

export const isVectorType = (type: string | undefined): boolean => !!type && VECTOR_TYPE.test(type.trim());

/** A vector read from a cell: dense values, or a sparse one's entries (1-based indices as pgvector writes them). */
export type VectorValue = { kind: 'dense'; values: number[] } | { kind: 'sparse'; dims: number; entries: [index: number, value: number][] };

const NUMBER = /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** A cell's text as a vector; null when it is none (also for arrays of one value or of non-numbers). */
export function parseVector(text: string | null | undefined): VectorValue | null {
	if (!text) return null;
	const s = text.trim();
	if (s.startsWith('[') && s.endsWith(']')) {
		const inner = s.slice(1, -1).trim();
		if (!inner) return null;
		const parts = inner.split(',');
		if (parts.length < 2) return null;
		const values: number[] = [];
		for (const part of parts) {
			const p = part.trim();
			if (!NUMBER.test(p)) return null;
			values.push(Number(p));
		}
		return { kind: 'dense', values };
	}
	// sparsevec: {1:0.5,3:0.2}/8, also {}/8.
	const sparse = /^\{([^}]*)\}\/(\d+)$/.exec(s);
	if (sparse) {
		const entries: [number, number][] = [];
		for (const part of sparse[1].split(',').filter(p => p.trim())) {
			const m = /^\s*(\d+)\s*:\s*(\S+)\s*$/.exec(part);
			if (!m || !NUMBER.test(m[2])) return null;
			entries.push([Number(m[1]), Number(m[2])]);
		}
		return { kind: 'sparse', dims: Number(sparse[2]), entries };
	}
	return null;
}

/** Whether every sampled value is a vector: at least 4 numbers each, all of the same length. */
export function looksLikeVectors(sample: string[]): boolean {
	if (!sample.length) return false;
	let dims = -1;
	for (const text of sample) {
		const v = parseVector(text);
		if (!v) return false;
		const n = v.kind === 'dense' ? v.values.length : v.dims;
		if (v.kind === 'dense' && n < 4) return false;
		if (dims >= 0 && n !== dims) return false;
		dims = n;
	}
	return true;
}

export const vectorDims = (v: VectorValue): number => (v.kind === 'dense' ? v.values.length : v.dims);

/** A number short: at most 4 significant digits after the point (`0.1235`, `-12.5`, `1.2e-7`). */
export function shortNumber(n: number): string {
	if (!Number.isFinite(n)) return String(n);
	if (n !== 0 && Math.abs(n) < 1e-4) return n.toExponential(1);
	return String(Number(n.toFixed(4)));
}

/** What a cell shows: the first values (`0.12, -0.5, 0.33 …`); the dimensions come separately. */
export function vectorHead(v: VectorValue, count: number = 3): string {
	if (v.kind === 'dense') return v.values.slice(0, count).map(shortNumber).join(', ') + (v.values.length > count ? ' …' : '');
	return (
		v.entries
			.slice(0, count)
			.map(([i, x]) => `${i}:${shortNumber(x)}`)
			.join(', ') + (v.entries.length > count ? ' …' : '')
	);
}

/** The vector as a JSON array (sparse ones in full, zeros filled in). */
export function vectorJson(v: VectorValue): string {
	if (v.kind === 'dense') return JSON.stringify(v.values);
	const values = new Array<number>(v.dims).fill(0);
	for (const [i, x] of v.entries) if (i >= 1 && i <= v.dims) values[i - 1] = x;
	return JSON.stringify(values);
}

/** Length, minimum and maximum of a vector (the record panel's summary). */
export function vectorStats(v: VectorValue): { norm: number; min: number; max: number; nonZero: number } {
	const values = v.kind === 'dense' ? v.values : v.entries.map(([, x]) => x);
	let sum = 0;
	let min = Infinity;
	let max = -Infinity;
	let nonZero = 0;
	for (const x of values) {
		sum += x * x;
		if (x < min) min = x;
		if (x > max) max = x;
		if (x !== 0) nonZero++;
	}
	if (v.kind === 'sparse' && v.entries.length < v.dims) {
		min = Math.min(min, 0);
		max = Math.max(max, 0);
	}
	return { norm: Math.sqrt(sum), min: values.length ? min : 0, max: values.length ? max : 0, nonZero };
}

/** pgvector's distance operators, for the SQL editor: what each one measures. */
export const PGVECTOR_OPERATORS: { op: string; detail: string }[] = [
	{ op: '<->', detail: 'L2 distance' },
	{ op: '<=>', detail: 'cosine distance' },
	{ op: '<#>', detail: 'negative inner product' },
	{ op: '<+>', detail: 'L1 distance' },
	{ op: '<~>', detail: 'Hamming distance (bit)' },
	{ op: '<%>', detail: 'Jaccard distance (bit)' },
];

/** pgvector's functions, for the completion. */
export const PGVECTOR_FUNCTIONS = ['l2_distance', 'cosine_distance', 'inner_product', 'l1_distance', 'vector_dims', 'vector_norm', 'l2_normalize', 'binary_quantize', 'subvector', 'hamming_distance', 'jaccard_distance', 'avg', 'sum'];
