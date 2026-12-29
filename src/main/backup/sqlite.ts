import { copyFile, rename, rm } from 'node:fs/promises';

/** Copies an SQLite file with the backup API, page by page, without blocking the window. */
export async function sqliteBackup(source: string, partial: string, report: (bytes: number, done?: number, total?: number) => void): Promise<void> {
	const sqlite = await import('node:sqlite');
	const db = new sqlite.DatabaseSync(source, { readOnly: true });
	try {
		const pageSize = Number((db.prepare('pragma page_size').get() as { page_size: number }).page_size) || 4096;
		if (typeof sqlite.backup === 'function')
			await sqlite.backup(db, partial, {
				rate: 256,
				progress: ({ totalPages, remainingPages }) => report((totalPages - remainingPages) * pageSize, totalPages - remainingPages, totalPages),
			});
		else db.exec(`vacuum into '${partial.replace(/'/g, "''")}'`);
	} finally {
		db.close();
	}
}

/** Puts an SQLite backup in place of the connection's file: checked copy first, then one rename. */
export async function sqliteRestore(backup: string, target: string, close: () => Promise<void>): Promise<void> {
	const sqlite = await import('node:sqlite');
	const staged = `${target}.restore-${process.pid}`;
	await copyFile(backup, staged);
	try {
		const check = new sqlite.DatabaseSync(staged, { readOnly: true });
		try {
			const result = check.prepare('pragma quick_check').get() as Record<string, unknown> | undefined;
			if (String(Object.values(result ?? {})[0]) !== 'ok') throw new Error('The backup file is damaged (quick_check failed)');
		} finally {
			check.close();
		}
		// Closed first, so no open handle writes into the replaced file; the window connects again afterwards.
		await close();
		// A journal of the old file would be applied to the new one.
		await rm(`${target}-wal`, { force: true });
		await rm(`${target}-shm`, { force: true });
		await rename(staged, target);
	} catch (err) {
		await rm(staged, { force: true });
		throw err;
	}
}
