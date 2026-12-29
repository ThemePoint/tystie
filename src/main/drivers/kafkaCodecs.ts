import * as kafkaModule from 'kafkajs';
import { decompress as zstdDecompress } from 'fzstd';
import lz4 from 'lz4js';
import snappy from 'snappyjs';

/**
 * kafkajs reads only gzip by itself. Producers often compress with Snappy, LZ4 or Zstandard, and a
 * batch kafkajs cannot decompress cannot be browsed at all: these pure-JS decoders fill the gap (we
 * only produce uncompressed, so Zstandard needs no compressor).
 */

/** Java's snappy-java writes "xerial" frames: a 16-byte header, then length-prefixed Snappy blocks. */
const XERIAL = Buffer.from([0x82, 0x53, 0x4e, 0x41, 0x50, 0x50, 0x59, 0x00]);

function unsnappy(buffer: Buffer): Buffer {
	if (buffer.length >= 16 && buffer.subarray(0, 8).equals(XERIAL)) {
		const chunks: Buffer[] = [];
		let at = 16;
		while (at + 4 <= buffer.length) {
			const size = buffer.readUInt32BE(at);
			at += 4;
			chunks.push(Buffer.from(snappy.uncompress(buffer.subarray(at, at + size))));
			at += size;
		}
		return Buffer.concat(chunks);
	}
	return Buffer.from(snappy.uncompress(buffer));
}

/** kafkajs is CommonJS: its exports are read off the module object (named imports miss some of them). */
export const kafkajs = ((kafkaModule as unknown as { default?: typeof kafkaModule }).default ?? kafkaModule) as typeof kafkaModule;

let registered = false;
export function registerCodecs(): void {
	if (registered) return;
	registered = true;
	const { CompressionCodecs, CompressionTypes } = kafkajs;
	const codecs = CompressionCodecs as Record<number, () => { compress(encoder: { buffer: Buffer }): Promise<Buffer>; decompress(buffer: Buffer): Promise<Buffer> }>;
	codecs[CompressionTypes.Snappy] = () => ({
		compress: async encoder => Buffer.from(snappy.compress(encoder.buffer)),
		decompress: async buffer => unsnappy(buffer),
	});
	codecs[CompressionTypes.LZ4] = () => ({
		compress: async encoder => Buffer.from(lz4.compress(encoder.buffer)),
		decompress: async buffer => Buffer.from(lz4.decompress(buffer)),
	});
	codecs[CompressionTypes.ZSTD] = () => ({
		compress: async () => {
			throw new Error('Zstandard compression is not supported for producing');
		},
		decompress: async buffer => Buffer.from(zstdDecompress(buffer)),
	});
}
