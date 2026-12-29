import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { z } from 'zod';
import {
	BACKUP_FORMATS,
	BACKUP_IPC,
	DUMP_TOOLS,
	backupFamily,
	validName,
	type BackupFamily,
	type BackupFileInfo,
	type BackupIssue,
	type BackupRequest,
	type CommandPreview,
	type DumpTool,
	type JobStarted,
	type RestoreRequest,
	type ToolInfo,
} from '../../shared/backup';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import { quoteIdent } from '../../shared/sqlNames';
import { resolveCloud } from '../cloud';
import * as sessions from '../drivers/sessions';
import { attemptLog } from '../logger';
import { getConfig } from '../storage/configStore';
import { getVaultData } from '../storage/vaultStore';
import { inspectFile, mysqlDumpDatabases, type InspectResult } from './inspect';
import { mongoBackupPlan, mongoRestorePlan, mysqlBackupPlan, mysqlRestorePlan, pgBackupPlan, pgRestorePlan, showCommand, type Plan, type Target } from './plan';
import { cancelAllJobs, cancelJob, startJob, startTask } from './run';
import { sqliteBackup, sqliteRestore } from './sqlite';
import { forgetVersions, listTools, resolveTool } from './tools';

const name = z.string().refine(validName, 'Invalid name');
const absolute = z
	.string()
	.min(1)
	.max(4096)
	.refine(p => path.isAbsolute(p) && !p.includes('\u0000'), 'The path must be absolute');

const backupSchema = z.object({
	connectionId: z.string().min(1).max(100),
	scope: z.enum(['database', 'schemas', 'tables']),
	schemas: z.array(name).max(1000),
	tables: z
		.array(
			z.object({
				schema: z
					.string()
					.max(255)
					.refine(s => !s.includes('\u0000')),
				table: name,
			}),
		)
		.max(5000),
	format: z.enum(['custom', 'plain', 'sql', 'archive', 'file']),
	content: z.enum(['both', 'schema', 'data']),
	options: z.record(z.string(), z.boolean()),
	file: absolute,
}) satisfies z.ZodType<BackupRequest>;

const restoreSchema = z.object({
	connectionId: z.string().min(1).max(100),
	file: absolute,
	database: z
		.string()
		.max(255)
		.refine(s => s === '' || validName(s), 'Invalid name'),
	createDatabase: z.boolean(),
	clean: z.boolean(),
	singleTransaction: z.boolean(),
	noOwner: z.boolean(),
}) satisfies z.ZodType<RestoreRequest>;

const toolPaths = () => getConfig().preferences.toolPaths ?? {};

function connectionOf(id: string): Connection {
	const connection = getVaultData().connections.find(c => c.id === id);
	if (!connection) throw new Error('Connection not found');
	return connection;
}

function familyOf(connection: Connection): BackupFamily {
	const family = backupFamily(connection.engine);
	if (!family) throw new Error('Backups are not available for this database');
	return family;
}

/** The session's endpoint; `fresh`: cloud logins sign in again (their tokens are short-lived). */
async function targetOf(connection: Connection, fresh: boolean): Promise<{ target: Target; dispose?: () => void }> {
	const open = sessions.openEndpoint(connection.id);
	if (!open) throw new Error('Connect first, then try again');
	if (connection.cloud && fresh) {
		const endpoint = await resolveCloud(connection, connection.cloud, attemptLog(connection.id));
		return { target: { connection, endpoint, serverVersion: open.serverVersion }, ...(endpoint.dispose ? { dispose: endpoint.dispose } : {}) };
	}
	return { target: { connection, endpoint: open.endpoint, serverVersion: open.serverVersion } };
}

const toolFor = (tool: DumpTool, serverVersion: string): Promise<ToolInfo> => resolveTool(tool, toolPaths()[tool], tool === 'mysqldump' || tool === 'mysql' ? { mariadb: /mariadb/i.test(serverVersion) } : undefined);

/** Names to back up must exist: the tools get nothing the explorer did not list. */
function checkNames(r: BackupRequest, family: BackupFamily, schemas: SchemaInfo[], problems: BackupIssue[]): void {
	const known = new Map(schemas.map(s => [s.name, new Set(s.tables.map(t => t.name))]));
	if (r.scope === 'schemas') {
		if (!r.schemas.length) problems.push({ code: 'nothingSelected' });
		for (const s of r.schemas) if (!known.has(s)) problems.push({ code: 'unknownSchema', params: { name: s } });
	}
	if (r.scope === 'tables') {
		if (!r.tables.length) problems.push({ code: 'nothingSelected' });
		for (const x of r.tables) if (!known.get(x.schema)?.has(x.table)) problems.push({ code: 'unknownTable', params: { name: family === 'postgres' ? `${x.schema}.${x.table}` : x.table } });
	}
}

/** Tables (collections) the tool will report on, for the progress. */
function expected(r: BackupRequest, schemas: SchemaInfo[], connection: Connection): number | undefined {
	if (r.content === 'schema') return undefined;
	if (r.scope === 'tables') return r.tables.length;
	const inScope = r.scope === 'schemas' ? schemas.filter(s => r.schemas.includes(s.name)) : backupFamily(connection.engine) === 'mysql' ? schemas.filter(s => s.name === connection.database) : schemas;
	const n = inScope.reduce((sum, s) => sum + s.tables.filter(t => t.kind === 'table').length, 0);
	return n || undefined;
}

interface Built {
	plan: Plan | null;
	preview: CommandPreview;
	family: BackupFamily;
	connection: Connection;
	dispose?: () => void;
	total?: number;
}

async function buildBackup(input: unknown, fresh: boolean): Promise<Built> {
	const r = backupSchema.parse(input);
	const connection = connectionOf(r.connectionId);
	const family = familyOf(connection);
	const problems: BackupIssue[] = [];
	const notes: BackupIssue[] = [];
	if (!BACKUP_FORMATS[family].includes(r.format)) problems.push({ code: 'badFormat' });
	if (family === 'sqlite') {
		if (!connection.filePath) problems.push({ code: 'noFile' });
		return { plan: null, preview: { command: `sqlite backup ${connection.filePath ?? ''} → ${r.file}`, tool: null, problems, notes }, family, connection };
	}
	const { target, dispose } = await targetOf(connection, fresh);
	const schemas = await sessions.listSchemas(r.connectionId);
	checkNames(r, family, schemas, problems);
	const tool = await toolFor(family === 'postgres' ? 'pg_dump' : family === 'mysql' ? 'mysqldump' : 'mongodump', target.serverVersion);
	const plan =
		family === 'postgres'
			? pgBackupPlan(target, tool, r, problems, notes)
			: family === 'mysql'
				? mysqlBackupPlan(target, tool, r, problems, notes)
				: mongoBackupPlan(target, tool, r, problems, notes, schemas.find(s => s.name === r.tables[0]?.schema)?.tables.map(x => x.name) ?? []);
	if (tool.customError) notes.push({ code: 'customPathUnusable', params: { tool: tool.tool, reason: tool.customError } });
	return { plan, preview: { command: tool.path ? showCommand(plan, r.file) : '', tool, problems, notes }, family, connection, total: expected(r, schemas, connection), ...(dispose ? { dispose } : {}) };
}

/** Databases a restore can go into. */
async function databases(id: string): Promise<string[]> {
	const connection = connectionOf(id);
	const family = familyOf(connection);
	if (family === 'sqlite') return [];
	if (family === 'postgres') {
		const result = await sessions.query(id, 'select datname from pg_database where datallowconn and not datistemplate order by 1', 10_000);
		return result.rows.map(r => String(r[0]));
	}
	return (await sessions.listSchemas(id)).map(s => s.name);
}

interface BuiltRestore extends Built {
	info: InspectResult;
	request: RestoreRequest;
}

async function buildRestore(input: unknown, fresh: boolean): Promise<BuiltRestore> {
	const r = restoreSchema.parse(input);
	const connection = connectionOf(r.connectionId);
	const family = familyOf(connection);
	const problems: BackupIssue[] = [];
	const notes: BackupIssue[] = [];
	// Read-only connections never write, also not by restoring (the dialog blocks it as well).
	if (connection.readOnly) problems.push({ code: 'readOnly' });
	const pgRestore = family === 'postgres' ? await toolFor('pg_restore', '') : null;
	const info = await inspectFile(r.file, pgRestore?.path ?? null);
	if (!info.families.includes(family)) problems.push({ code: 'wrongFile', params: { kind: info.kind } });
	if (family === 'sqlite') {
		if (!connection.filePath) problems.push({ code: 'noFile' });
		notes.push({ code: 'sqliteReplaces' });
		return { plan: null, preview: { command: `cp ${r.file} ${connection.filePath ?? ''}`, tool: null, problems, notes }, family, connection, info, request: r };
	}
	if (family !== 'mongodb' && !r.database) problems.push({ code: 'noDatabase' });
	if (r.database && !r.createDatabase && family !== 'mongodb') {
		const list = await databases(r.connectionId).catch(() => null);
		if (list && !list.includes(r.database)) problems.push({ code: 'databaseMissing', params: { name: r.database } });
	}
	const { target, dispose } = await targetOf(connection, fresh);
	let plan: Plan;
	let tool: ToolInfo;
	if (family === 'postgres') {
		tool = info.kind === 'pg-custom' || info.kind === 'pg-directory' ? (pgRestore ?? (await toolFor('pg_restore', ''))) : await toolFor('psql', target.serverVersion);
		plan = pgRestorePlan(target, tool, r, info, problems, notes);
	} else if (family === 'mysql') {
		tool = await toolFor('mysql', target.serverVersion);
		plan = mysqlRestorePlan(target, tool, r, info, problems, notes);
		const own = info.kind === 'mysql-sql' || info.kind === 'sql' ? await mysqlDumpDatabases(r.file, info.gzip) : [];
		if (own.length) notes.push({ code: 'mysqlOwnDatabases', params: { names: own.join(', ') } });
	} else {
		tool = await toolFor('mongorestore', target.serverVersion);
		plan = mongoRestorePlan(target, tool, r, info, problems, notes);
	}
	if (tool.customError) notes.push({ code: 'customPathUnusable', params: { tool: tool.tool, reason: tool.customError } });
	return { plan, preview: { command: tool.path ? showCommand(plan, r.file) : '', tool, problems, notes }, family, connection, info, request: r, total: info.tables, ...(dispose ? { dispose } : {}) };
}

/** Fails with the first problem; the dialog shows them all before it lets anyone start. */
function refuse(preview: CommandPreview, dispose?: () => void): void {
	if (!preview.problems.length) return;
	dispose?.();
	throw new Error(`Can not start: ${preview.problems.map(p => p.code).join(', ')}`);
}

let lastDir: string | undefined;

export function registerBackupIpc(): void {
	app.on('before-quit', cancelAllJobs);

	ipcMain.handle(BACKUP_IPC.TOOLS, async (): Promise<ToolInfo[]> => {
		forgetVersions();
		return listTools(toolPaths());
	});

	ipcMain.handle(BACKUP_IPC.PICK_TOOL, async (e, tool: unknown): Promise<string | null> => {
		if (!DUMP_TOOLS.includes(tool as DumpTool)) throw new Error('Unknown tool');
		const win = BrowserWindow.fromWebContents(e.sender);
		const start = process.platform === 'darwin' ? '/opt/homebrew/bin' : os.homedir();
		const options: Electron.OpenDialogOptions = { title: String(tool), defaultPath: start, properties: ['openFile', 'showHiddenFiles'] };
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});

	ipcMain.handle(BACKUP_IPC.PICK_TARGET, async (e, suggested: unknown): Promise<string | null> => {
		const fileName = typeof suggested === 'string' ? path.basename(suggested).slice(0, 200) : 'backup';
		const win = BrowserWindow.fromWebContents(e.sender);
		const options: Electron.SaveDialogOptions = { defaultPath: path.join(lastDir ?? app.getPath('documents'), fileName), properties: ['createDirectory', 'showOverwriteConfirmation'] };
		const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) return null;
		lastDir = path.dirname(result.filePath);
		return result.filePath;
	});

	ipcMain.handle(BACKUP_IPC.PICK_SOURCE, async (e): Promise<string | null> => {
		const win = BrowserWindow.fromWebContents(e.sender);
		const options: Electron.OpenDialogOptions = {
			defaultPath: lastDir ?? app.getPath('documents'),
			properties: ['openFile'],
			filters: [
				{ name: 'Backup', extensions: ['dump', 'backup', 'sql', 'gz', 'archive', 'sqlite', 'sqlite3', 'db'] },
				{ name: '*', extensions: ['*'] },
			],
		};
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		const file = result.canceled ? null : (result.filePaths[0] ?? null);
		if (file) lastDir = path.dirname(file);
		return file;
	});

	ipcMain.handle(BACKUP_IPC.PREVIEW, async (_e, request: unknown): Promise<CommandPreview> => (await buildBackup(request, false)).preview);

	ipcMain.handle(BACKUP_IPC.START, async (e, request: unknown): Promise<JobStarted> => {
		const built = await buildBackup(request, true);
		refuse(built.preview, built.dispose);
		const r = backupSchema.parse(request);
		if (built.family === 'sqlite') {
			const source = built.connection.filePath ?? '';
			const jobId = startTask(e.sender, { kind: 'backup', connectionId: r.connectionId, output: r.file, what: 'SQLite backup API', work: (report, partial) => sqliteBackup(source, partial ?? '', report) });
			return { jobId, command: built.preview.command };
		}
		const plan = built.plan as Plan;
		const what = `${plan.tool.version ?? plan.tool.tool}, ${r.format}, ${r.scope}${r.scope === 'schemas' ? ` (${r.schemas.length})` : r.scope === 'tables' ? ` (${r.tables.length})` : ''}, ${r.content}`;
		const jobId = await startJob(e.sender, { kind: 'backup', connectionId: r.connectionId, plan, output: r.file, ...(built.total ? { total: built.total } : {}), what, ...(built.dispose ? { dispose: built.dispose } : {}) });
		return { jobId, command: built.preview.command };
	});

	ipcMain.handle(BACKUP_IPC.INSPECT, async (_e, file: unknown): Promise<BackupFileInfo> => {
		const checked = absolute.parse(file);
		const pgRestore = await toolFor('pg_restore', '');
		const info: BackupFileInfo & { tables?: number } = await inspectFile(checked, pgRestore.path);
		delete info.tables;
		return info;
	});

	ipcMain.handle(BACKUP_IPC.DATABASES, (_e, id: unknown): Promise<string[]> => databases(z.string().parse(id)));

	ipcMain.handle(BACKUP_IPC.RESTORE_PREVIEW, async (_e, request: unknown): Promise<CommandPreview> => (await buildRestore(request, false)).preview);

	ipcMain.handle(BACKUP_IPC.RESTORE, async (e, request: unknown): Promise<JobStarted> => {
		const built = await buildRestore(request, true);
		refuse(built.preview, built.dispose);
		const r = built.request;
		if (built.family === 'sqlite') {
			const target = built.connection.filePath ?? '';
			const size = (await stat(r.file)).size;
			const jobId = startTask(e.sender, {
				kind: 'restore',
				connectionId: r.connectionId,
				what: 'SQLite file replaced',
				work: async report => {
					await sqliteRestore(r.file, target, () => sessions.disconnect(r.connectionId));
					report(size);
				},
			});
			return { jobId, command: built.preview.command };
		}
		const plan = built.plan as Plan;
		const engine = built.connection.engine;
		const q = (sql: string): Promise<unknown> => sessions.query(r.connectionId, sql, 1);
		// Creating and emptying the target run through tystie's own session, before the tool starts.
		const before = async (): Promise<void> => {
			if (built.family === 'mongodb' || !r.database) return;
			const exists = (await databases(r.connectionId)).includes(r.database);
			if (built.family === 'mysql' && r.clean && exists) await q(`drop database ${quoteIdent(engine, r.database)}`);
			if (!exists || (built.family === 'mysql' && r.clean)) {
				if (!exists && !r.createDatabase) throw new Error(`The database ${r.database} does not exist`);
				await q(`create database ${quoteIdent(engine, r.database)}`);
			}
		};
		const what = `${plan.tool.version ?? plan.tool.tool}, ${built.info.kind}${built.info.gzip ? ' (gzip)' : ''}${r.clean ? ', clean' : ''}${r.singleTransaction ? ', single transaction' : ''}`;
		const jobId = await startJob(e.sender, {
			kind: 'restore',
			connectionId: r.connectionId,
			plan,
			...(plan.stdinFrom ? { totalBytes: built.info.size } : {}),
			...(built.total ? { total: built.total } : {}),
			before,
			what,
			...(built.dispose ? { dispose: built.dispose } : {}),
		});
		return { jobId, command: built.preview.command };
	});

	ipcMain.handle(BACKUP_IPC.CANCEL, (_e, jobId: unknown): void => {
		if (typeof jobId === 'string') cancelJob(jobId);
	});

	ipcMain.handle(BACKUP_IPC.REVEAL, (_e, file: unknown): void => {
		shell.showItemInFolder(absolute.parse(file));
	});
}

export { cancelAllJobs };
