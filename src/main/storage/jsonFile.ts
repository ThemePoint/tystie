import fs from 'node:fs';
import path from 'node:path';

/** Owner-only: config and secrets are never readable by other users on the machine. */
const FILE_MODE = 0o600;

/** Reads and parses a JSON file. `undefined` if it does not exist; throws on unreadable or invalid JSON. */
export function readJson(file: string): unknown {
	let raw: string;
	try {
		raw = fs.readFileSync(file, 'utf8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw err;
	}
	return JSON.parse(raw);
}

/**
 * Writes JSON atomically: temp file in the same folder → fsync → rename. A crash or power loss
 * mid-write leaves either the old or the new file, never a truncated one.
 */
export function writeJsonAtomic(file: string, data: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	const fd = fs.openSync(tmp, 'w', FILE_MODE);
	try {
		fs.writeFileSync(fd, `${JSON.stringify(data, null, '\t')}\n`);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, file);
	// rename keeps the temp file's mode, but an existing file from older builds may be looser.
	fs.chmodSync(file, FILE_MODE);
}

/** Moves a file that could not be read aside (`config.json.corrupt-<timestamp>`), so nothing is lost silently. */
export function quarantine(file: string): string | undefined {
	if (!fs.existsSync(file)) return undefined;
	const target = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
	fs.renameSync(file, target);
	return target;
}
