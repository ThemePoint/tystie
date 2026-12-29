import { BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { IPC, type Connection } from '../../shared/ipc';
import {
	DATE_ORDERS,
	IMPORT_ENCODINGS,
	IMPORT_EXTENSIONS,
	IMPORT_FORMATS,
	MAX_BATCH_SIZE,
	VALUE_KINDS,
	importSupport,
	type CheckResult,
	type FileSample,
	type ImportFile,
	type ImportPlan,
	type ImportSummary,
	type ParseSettings,
} from '../../shared/dataImport';
import { dialectOf } from '../../shared/platforms';
import { getVaultData } from '../storage/vaultStore';
import { connectionLog } from '../logger';
import { withSession } from '../drivers/sessions';
import { ImportFileError, detectSettings, fileName, sample } from './read';
import { ImportCancelled, checkFile, previewStatements, runImport, type Target } from './run';

/**
 * The data import's IPC: files are picked or dropped, then named by a token (the window never sends
 * paths again); checks, previews and runs need a live connection. Read-only connections can look,
 * not write. Logs name kinds and counts only, never files, tables or values.
 */

interface OpenFile {
	path: string;
	name: string;
	size: number;
}
const files = new Map<string, OpenFile>();
const jobs = new Map<string, AbortController>();
/** The running check per file; a new one stops the one before. */
const checks = new Map<string, AbortController>();

const settingsSchema = z.object({
	format: z.enum(IMPORT_FORMATS as [ParseSettings['format'], ...ParseSettings['format'][]]),
	encoding: z.enum(IMPORT_ENCODINGS as [ParseSettings['encoding'], ...ParseSettings['encoding'][]]),
	delimiter: z.string().min(1).max(1),
	quote: z.string().max(1),
	header: z.boolean(),
	sheet: z.string().max(255),
});
const name = z.string().max(500);
const planSchema = z.object({
	schema: name,
	table: z.string().min(1).max(500),
	settings: settingsSchema,
	rules: z
		.array(
			z.object({
				source: z.number().int().min(0).max(100_000),
				target: z.string().min(1).max(500),
				kind: z.enum(VALUE_KINDS as [string, ...string[]]),
				decimal: z.enum(['.', ',']),
				dateOrder: z.enum(DATE_ORDERS as [string, ...string[]]),
				empty: z.enum(['null', 'default', 'empty']),
			}),
		)
		.min(1)
		.max(2000),
	mode: z.enum(['insert', 'upsert']),
	truncate: z.boolean(),
	transaction: z.enum(['single', 'batches']),
	batchSize: z.number().int().min(1).max(MAX_BATCH_SIZE),
	onError: z.enum(['stop', 'skip']),
	trim: z.boolean(),
});

function fileOf(token: unknown): OpenFile {
	const file = typeof token === 'string' ? files.get(token) : undefined;
	if (!file) throw new Error('The file is no longer open. Choose it again');
	return file;
}
const connectionOf = (id: unknown): Connection => {
	const connection = getVaultData().connections.find(c => c.id === id);
	if (!connection) throw new Error('Unknown connection');
	if (!importSupport(connection.engine)) throw new Error('Data can not be imported into this database');
	return connection;
};

/** The table as main reads it itself (never as the window says it is). */
async function targetOf(connection: Connection, plan: ImportPlan): Promise<Target> {
	if (dialectOf(connection.engine) === 'mongodb') return { engine: connection.engine, shape: null };
	const shape = await withSession(connection.id, s => s.tableInfo(plan.schema, plan.table));
	if (shape.kind === 'view') throw new Error('Rows can not be imported into a view');
	return { engine: connection.engine, shape };
}

async function register(path: string): Promise<ImportFile> {
	const info = await stat(path);
	if (!info.isFile()) throw new Error('This is not a file');
	const { settings, sheets } = await detectSettings(path);
	const token = randomUUID();
	files.set(token, { path, name: fileName(path), size: info.size });
	return { token, name: fileName(path), size: info.size, settings, sheets };
}

/** File errors come back as they are; anything else from parsing gets a short, plain message. */
function readError(err: unknown): Error {
	if (err instanceof ImportFileError) return err;
	const message = (err as Error)?.message ?? String(err);
	return new Error(/Unexpected|JSON/.test(message) ? `The file is not valid JSON: ${message}` : message);
}

export function registerDataImportIpc(): void {
	ipcMain.handle(IPC.DATA_IMPORT_PICK, async (e): Promise<ImportFile | null> => {
		const win = BrowserWindow.fromWebContents(e.sender);
		const options: Electron.OpenDialogOptions = {
			properties: ['openFile'],
			filters: [
				{ name: 'CSV, TSV, JSON, NDJSON, Excel', extensions: IMPORT_EXTENSIONS },
				{ name: '*', extensions: ['*'] },
			],
		};
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		const path = result.canceled ? undefined : result.filePaths[0];
		if (!path) return null;
		try {
			return await register(path);
		} catch (err) {
			throw readError(err);
		}
	});

	// A dropped file: its path comes from the window (webUtils), so it must look like a data file.
	ipcMain.handle(IPC.DATA_IMPORT_OPEN, async (_e, path: unknown): Promise<ImportFile> => {
		if (typeof path !== 'string' || !isAbsolute(path) || path.length > 4096) throw new Error('This file can not be opened');
		if (!IMPORT_EXTENSIONS.includes(extname(path).toLowerCase().slice(1))) throw new Error('Only CSV, TSV, JSON, NDJSON and Excel files (.xlsx) can be imported');
		try {
			return await register(path);
		} catch (err) {
			throw readError(err);
		}
	});

	ipcMain.handle(IPC.DATA_IMPORT_SAMPLE, async (_e, token: unknown, settings: unknown): Promise<FileSample> => {
		const file = fileOf(token);
		try {
			return await sample(file.path, settingsSchema.parse(settings));
		} catch (err) {
			throw readError(err);
		}
	});

	ipcMain.handle(IPC.DATA_IMPORT_CHECK, async (_e, id: unknown, token: unknown, input: unknown): Promise<CheckResult | null> => {
		const file = fileOf(token);
		const connection = connectionOf(id);
		const plan = planSchema.parse(input) as ImportPlan;
		checks.get(file.path)?.abort();
		const control = new AbortController();
		checks.set(file.path, control);
		try {
			return await checkFile(file.path, plan, await targetOf(connection, plan), control.signal);
		} catch (err) {
			// Replaced by a newer check: the window waits for that one.
			if (err instanceof ImportCancelled || (err as Error).name === 'AbortError') return null;
			throw readError(err);
		} finally {
			if (checks.get(file.path) === control) checks.delete(file.path);
		}
	});

	ipcMain.handle(IPC.DATA_IMPORT_PREVIEW, async (_e, id: unknown, token: unknown, input: unknown): Promise<{ text: string; rows: number; statements: number }> => {
		const file = fileOf(token);
		const connection = connectionOf(id);
		const plan = planSchema.parse(input) as ImportPlan;
		const target = await targetOf(connection, plan);
		return withSession(connection.id, s => previewStatements(file.path, plan, target, s));
	});

	ipcMain.handle(IPC.DATA_IMPORT_RUN, async (e, id: unknown, token: unknown, input: unknown, jobId: unknown): Promise<ImportSummary> => {
		const file = fileOf(token);
		const connection = connectionOf(id);
		// Read-only connections never write, whatever the window shows.
		if (connection.readOnly) throw new Error('This connection is read-only');
		if (typeof jobId !== 'string' || !jobId || jobs.has(jobId)) throw new Error('Invalid import');
		const plan = planSchema.parse(input) as ImportPlan;
		const target = await targetOf(connection, plan);
		const control = new AbortController();
		jobs.set(jobId, control);
		const log = connectionLog(connection.id);
		const sender = e.sender;
		try {
			const summary = await withSession(connection.id, s =>
				runImport(file.path, plan, target, s, {
					signal: control.signal,
					progress: p => void (!sender.isDestroyed() && sender.send(IPC.DATA_IMPORT_PROGRESS, { jobId, ...p })),
				}),
			);
			const how = `${plan.settings.format}, ${plan.mode}${plan.truncate ? ' after emptying' : ''}, ${plan.transaction === 'single' ? 'one transaction' : `batches of ${plan.batchSize}`}`;
			const counts = `${summary.committed} rows written, ${summary.skipped} skipped, ${summary.failed} refused (${how})`;
			if (summary.cancelled) log.info(`Data import cancelled: ${counts}`);
			else if (summary.error || summary.invalid) log.warn(`Data import stopped: ${counts}`);
			else log.info(`Data imported: ${counts}`);
			return summary;
		} catch (err) {
			log.warn('Data import could not start');
			throw readError(err);
		} finally {
			jobs.delete(jobId);
		}
	});

	ipcMain.handle(IPC.DATA_IMPORT_CANCEL, (_e, jobId: unknown): void => {
		if (typeof jobId === 'string') jobs.get(jobId)?.abort();
	});

	ipcMain.handle(IPC.DATA_IMPORT_CLOSE, (_e, token: unknown): void => {
		if (typeof token === 'string') files.delete(token);
	});
}
