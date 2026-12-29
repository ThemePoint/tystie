import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import type { SealedSecrets } from '../../shared/importers';

/**
 * Secrets in an export file: sealed with a password the user picks at export and types again at
 * import. scrypt (N = 2^15) turns it into an AES-256-GCM key; the tag fails on a wrong password or a
 * changed file, so nothing half-decrypted is ever used.
 */
const PARAMS = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
/** Binds the ciphertext to its purpose. */
const AAD = Buffer.from('tystie/export/secrets/v1');

const keyOf = (password: string, salt: Buffer): Promise<Buffer> => new Promise((resolve, reject) => scrypt(password.normalize('NFC'), salt, 32, PARAMS, (err, key) => (err ? reject(err) : resolve(key))));

export async function seal(value: unknown, password: string): Promise<SealedSecrets> {
	const salt = randomBytes(16);
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', await keyOf(password, salt), iv);
	cipher.setAAD(AAD);
	const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
	return { kdf: 'scrypt', salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** The sealed value, or null for a wrong password (or a damaged file). */
export async function unseal<T>(sealed: SealedSecrets, password: string): Promise<T | null> {
	try {
		const decipher = createDecipheriv('aes-256-gcm', await keyOf(password, Buffer.from(sealed.salt, 'base64')), Buffer.from(sealed.iv, 'base64'));
		decipher.setAAD(AAD);
		decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
		const text = Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]).toString('utf8');
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}
