import { BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { IPC, type HistoryEntry, type OpenTab, type QueryConsole, type QueryConsoleInput, type QueryFile, type QueryFileContent } from '../../shared/ipc';
import { getVaultData, updateVaultData } from '../storage/vaultStore';
import { queryFileType } from '../../shared/platforms';
import { keptPin, PIN_KEEP_MAX, type PinnedResult } from '../../shared/pinnedResults';
import { pinnedResultSchema } from '../storage/schema';
import { paramSpecsSchema } from '../storage/queryBookSchema';
import { cleanParams, type QueryParams } from '../../shared/sqlParams';

/** Larger files are refused; the editor is meant for scripts, not for dumps. */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** The connection's query language, as dialog filters (and the first extension for new files). */
function fileTypeOf(connectionId: string): { filters: Electron.FileFilter[]; extension: string } {
	const engine = getVaultData().connections.find(c => c.id === connectionId)?.engine;
	const type = engine ? queryFileType(engine) : { label: 'SQL', extensions: ['sql'] };
	return {
		filters: [
			{ name: type.label, extensions: type.extensions },
			{ name: '*', extensions: ['*'] },
		],
		extension: type.extensions[0],
	};
}

const knownConnection = (id: unknown): string => {
	if (typeof id !== 'string' || !getVaultData().connections.some(c => c.id === id)) throw new Error('Unknown connection');
	return id;
};

/** The renderer only names files by id; paths come from the vault, where only dialogs put them. */
const fileById = (id: unknown): QueryFile => {
	const file = getVaultData().queryFiles.find(f => f.id === id);
	if (!file) throw new Error('Unknown query file');
	return file;
};

async function readSql(filePath: string): Promise<string> {
	const info = await stat(filePath);
	if (!info.isFile()) throw new Error('Not a file');
	if (info.size > MAX_FILE_BYTES) throw new Error(`The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
	return readFile(filePath, 'utf8');
}

/** Adds a file to the vault, or rebinds it if it is already known. */
function register(connectionId: string, filePath: string): QueryFile {
	const known = getVaultData().queryFiles.find(f => f.path === filePath);
	const file: QueryFile = { id: known?.id ?? randomUUID(), connectionId, path: filePath, name: path.basename(filePath) };
	updateVaultData(d => {
		d.queryFiles = [...d.queryFiles.filter(f => f.id !== file.id), file];
	});
	return file;
}

/** Most statements kept per connection; older ones drop off. */
const HISTORY_PER_CONNECTION = 500;

const parent = (): BrowserWindow | undefined => BrowserWindow.getFocusedWindow() ?? undefined;

export function registerQueriesIpc(): void {
	// ---- consoles: text in the vault, saved as the user types ----
	ipcMain.handle(IPC.CONSOLES_LIST, (): QueryConsole[] => getVaultData().consoles);

	ipcMain.handle(IPC.CONSOLE_SAVE, (_e, input: QueryConsoleInput): QueryConsole => {
		const saved: QueryConsole = {
			id: input.id ?? randomUUID(),
			connectionId: knownConnection(input.connectionId),
			name: String(input.name ?? ''),
			sql: String(input.sql ?? ''),
			...(typeof input.schema === 'string' && input.schema ? { schema: input.schema.slice(0, 200) } : {}),
			...(input.params ? { params: paramSpecsSchema.parse(input.params) } : {}),
			updatedAt: new Date().toISOString(),
		};
		updateVaultData(d => {
			const index = d.consoles.findIndex(c => c.id === saved.id);
			if (index >= 0) d.consoles[index] = saved;
			else d.consoles.push(saved);
		});
		return saved;
	});

	// ---- pinned results kept with their consoles: capped (rows, size, count), the newest win ----
	ipcMain.handle(IPC.CONSOLE_PINS_LIST, (): PinnedResult[] => getVaultData().pinnedResults ?? []);
	ipcMain.handle(IPC.CONSOLE_PIN_SAVE, (_e, consoleId: unknown, pin: unknown): void => {
		if (typeof consoleId !== 'string' || !getVaultData().consoles.some(c => c.id === consoleId)) throw new Error('Unknown console');
		const kept = pin === null ? null : pinnedResultSchema.parse(keptPin({ ...(pin as PinnedResult), consoleId }));
		updateVaultData(d => {
			const others = (d.pinnedResults ?? []).filter(p => p.consoleId !== consoleId);
			d.pinnedResults = kept ? [...others.slice(-(PIN_KEEP_MAX - 1)), kept] : others;
		});
	});

	// ---- last parameter values per console or file: only in the vault, values capped, the newest 200 kept ----
	ipcMain.handle(IPC.CONSOLE_PARAMS_LIST, (): Record<string, QueryParams> => getVaultData().consoleParams ?? {});
	ipcMain.handle(IPC.CONSOLE_PARAMS_SAVE, (_e, key: unknown, raw: unknown): void => {
		const data = getVaultData();
		if (typeof key !== 'string' || !(data.consoles.some(c => c.id === key) || data.queryFiles.some(f => f.id === key))) throw new Error('Unknown console');
		const params = Object.fromEntries(Object.entries(cleanParams(raw) ?? {}).filter(([, v]) => v.value.length <= 10_000));
		updateVaultData(d => {
			const all = { ...(d.consoleParams ?? {}) };
			delete all[key];
			const kept = Object.entries({ ...all, [key]: params }).slice(-200);
			d.consoleParams = Object.fromEntries(kept);
		});
	});

	ipcMain.handle(
		IPC.CONSOLE_DELETE,
		(_e, id: string): QueryConsole[] =>
			updateVaultData(d => {
				d.consoles = d.consoles.filter(c => c.id !== id);
				if (d.consoleParams?.[id]) delete d.consoleParams[id];
			}).consoles,
	);

	// ---- query files: content on disk ----
	ipcMain.handle(IPC.QUERY_FILES_LIST, (): QueryFile[] => getVaultData().queryFiles);

	ipcMain.handle(IPC.QUERY_FILE_OPEN, async (_e, connectionId: unknown): Promise<QueryFileContent | null> => {
		const id = knownConnection(connectionId);
		const window = parent();
		const options: Electron.OpenDialogOptions = { properties: ['openFile'], filters: fileTypeOf(id).filters };
		const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
		const filePath = result.filePaths[0];
		if (result.canceled || !filePath) return null;
		const content = await readSql(filePath);
		return { file: register(id, filePath), content };
	});

	ipcMain.handle(IPC.QUERY_FILE_READ, async (_e, id: unknown): Promise<QueryFileContent> => {
		const file = fileById(id);
		return { file, content: await readSql(file.path) };
	});

	ipcMain.handle(IPC.QUERY_FILE_WRITE, async (_e, id: unknown, content: unknown): Promise<void> => {
		if (typeof content !== 'string' || content.length > MAX_FILE_BYTES) throw new Error('Invalid content');
		await writeFile(fileById(id).path, content, 'utf8');
	});

	ipcMain.handle(IPC.QUERY_FILE_SAVE_AS, async (_e, connectionId: unknown, content: unknown, suggestedName: unknown): Promise<QueryFile | null> => {
		const id = knownConnection(connectionId);
		if (typeof content !== 'string' || content.length > MAX_FILE_BYTES) throw new Error('Invalid content');
		const type = fileTypeOf(id);
		const name = `${String(suggestedName ?? 'query').replace(/[/\\:*?"<>|]+/g, '-') || 'query'}.${type.extension}`;
		const window = parent();
		const options: Electron.SaveDialogOptions = { defaultPath: name, filters: type.filters };
		const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) return null;
		await writeFile(result.filePath, content, 'utf8');
		return register(id, result.filePath);
	});

	ipcMain.handle(IPC.QUERY_FILE_FORGET, (_e, id: string): QueryFile[] => updateVaultData(d => void (d.queryFiles = d.queryFiles.filter(f => f.id !== id))).queryFiles);

	ipcMain.handle(IPC.WORKSPACE_TABS_GET, (): OpenTab[] => getVaultData().openTabs);
	// The vault schema validates the list; an invalid one throws and nothing is saved.
	// Delete / key update previews (`cascade`) and file tabs (`storagefile`) are one-off tabs, never saved.
	ipcMain.handle(
		IPC.WORKSPACE_TABS_SAVE,
		(_e, tabs: OpenTab[]): void =>
			void updateVaultData(d => void (d.openTabs = (Array.isArray(tabs) ? tabs : []).filter((tab): tab is OpenTab & { kind: Exclude<OpenTab['kind'], 'cascade' | 'storagefile'> } => tab.kind !== 'cascade' && tab.kind !== 'storagefile'))),
	);

	// ---- history: what consoles ran, per connection (the statement text stays in the vault) ----
	ipcMain.handle(IPC.HISTORY_LIST, (_e, connectionId: string): HistoryEntry[] =>
		getVaultData()
			.queryHistory.filter(h => h.connectionId === connectionId)
			.reverse(),
	);
	ipcMain.handle(IPC.HISTORY_ADD, (_e, input: Omit<HistoryEntry, 'id' | 'at'>): void => {
		if (!getVaultData().connections.some(c => c.id === input?.connectionId) || typeof input.sql !== 'string' || !input.sql.trim()) return;
		const entry: HistoryEntry = {
			id: randomUUID(),
			connectionId: input.connectionId,
			sql: input.sql.trim().slice(0, 20_000),
			at: new Date().toISOString(),
			durationMs: Math.max(0, Math.min(86_400_000, Math.round(Number(input.durationMs) || 0))),
			...(typeof input.rows === 'number' && input.rows >= 0 ? { rows: Math.floor(input.rows) } : {}),
			...(input.failed ? { failed: true } : {}),
		};
		updateVaultData(d => {
			// The same statement run again moves to the top instead of filling the list.
			const others = d.queryHistory.filter(h => !(h.connectionId === entry.connectionId && h.sql === entry.sql));
			const own = others.filter(h => h.connectionId === entry.connectionId);
			const drop = new Set(own.slice(0, Math.max(0, own.length - (HISTORY_PER_CONNECTION - 1))).map(h => h.id));
			d.queryHistory = [...others.filter(h => !drop.has(h.id)), entry];
		});
	});
	ipcMain.handle(IPC.HISTORY_CLEAR, (_e, connectionId: string): void => void updateVaultData(d => void (d.queryHistory = d.queryHistory.filter(h => h.connectionId !== connectionId))));

	ipcMain.handle(IPC.QUERY_FILE_REVEAL, (_e, id: unknown): void => shell.showItemInFolder(fileById(id).path));
}
