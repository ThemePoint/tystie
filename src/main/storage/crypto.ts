import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import type { KdfParams, Sealed } from './schema';

/**
 * Crypto primitives for the vault, all from Node's built-in OpenSSL bindings:
 * - scrypt (memory-hard KDF) turns the master password into a key-encryption key.
 * - AES-256-GCM encrypts and authenticates; a wrong key or any change to the file fails the tag check.
 */

/** N=2^17, r=8 → 128 MiB and roughly half a second per attempt: cheap once, expensive to brute-force. */
export const DEFAULT_KDF: Omit<KdfParams, 'salt'> = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 };

export const KEY_BYTES = 32;

/** Bytes of RAM scrypt needs for these parameters. */
export const scryptMemory = (kdf: Pick<KdfParams, 'N' | 'r' | 'p'>): number => 128 * kdf.N * kdf.r * kdf.p;

export function newKdfParams(): KdfParams {
	return { ...DEFAULT_KDF, salt: randomBytes(16).toString('base64') };
}

export function deriveKey(password: string, kdf: KdfParams): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		// NFKC: the same password typed on another keyboard/OS yields the same bytes.
		scrypt(password.normalize('NFKC'), Buffer.from(kdf.salt, 'base64'), KEY_BYTES, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 2 * scryptMemory(kdf) }, (err, key) => (err ? reject(err) : resolve(key)));
	});
}

/**
 * Encrypts with a fresh random IV every time. `aad` (additional authenticated data) binds the
 * ciphertext to its context, e.g. the account id, so blobs cannot be swapped between files.
 */
export function seal(key: Buffer, plaintext: Buffer, aad: string): Sealed {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(Buffer.from(aad, 'utf8'));
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

/** Throws if the key is wrong or anything (ciphertext, IV, tag, AAD) was modified. */
export function open(key: Buffer, sealed: Sealed, aad: string): Buffer {
	const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
	decipher.setAAD(Buffer.from(aad, 'utf8'));
	decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
	return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]);
}
