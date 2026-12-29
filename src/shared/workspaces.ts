import type { OpenTab } from './ipc';

/**
 * Named workspaces ("Arbeitsstände"): a saved set of tabs with the split layout, brought back with one
 * click. Stored in the vault (`VaultData.workspaces`), each entry with its own format version `v`, so
 * a later format can be added without touching the ones that are there. Tabs name what they show
 * (console id, table name), never its content.
 */
export const WORKSPACE_VERSION = 1;
export const WORKSPACE_NAME_MAX = 100;
export const WORKSPACES_MAX = 100;
export const WORKSPACE_TABS_MAX = 100;
/** Tabs remembered per connection (brought back when it connects again). */
export const RECENT_TABS_MAX = 30;

/** A tab of a workspace. `where` / `orderBy`: a table's filter and sort, part of the format but not filled yet (the table page does not report them). */
export interface WorkspaceTab extends OpenTab {
	where?: string;
	orderBy?: string;
	/** What the tab bar showed (console or table name), to say which tab was skipped once it is gone. */
	label?: string;
}

export interface Workspace {
	v: typeof WORKSPACE_VERSION;
	id: string;
	name: string;
	/** ISO timestamps. */
	createdAt: string;
	updatedAt: string;
	tabs: WorkspaceTab[];
	/** Index in `tabs` of the main pane's tab and of the right pane's (split view). */
	active?: number;
	side?: number;
}

export type WorkspaceInput = Pick<Workspace, 'name' | 'tabs' | 'active' | 'side'>;

/** Why a saved tab can not be opened again; `name` says which one. */
export interface SkippedTab {
	reason: 'connection' | 'console' | 'file' | 'virtual' | 'board' | 'table';
	name: string;
}

/** What is known about the objects saved tabs point at. */
export interface TabTargets {
	connections: { id: string; sqlTables: boolean }[];
	consoles: string[];
	files: string[];
	virtualViews: string[];
	/** Undefined while the boards are not loaded: they are not checked then. */
	boards?: string[];
	/** Schemas and their tables of a connection, live or from its last connect; undefined: not known, not checked. */
	schemasOf: (connectionId: string) => { name: string; tables: { name: string }[] }[] | undefined;
}

/** Splits saved tabs into those that can be opened and those whose console, file, table, … is gone. */
export function sortOutTabs<T extends WorkspaceTab>(tabs: T[], targets: TabTargets, boardScope: string): { ok: T[]; skipped: SkippedTab[] } {
	const ok: T[] = [];
	const skipped: SkippedTab[] = [];
	const label = (tab: T, fallback: string): string => tab.label || fallback;
	for (const tab of tabs) {
		const skip = (reason: SkippedTab['reason'], name: string): void => void skipped.push({ reason, name });
		if (tab.kind === 'board') {
			if (tab.connectionId !== boardScope || (targets.boards && !targets.boards.includes(tab.id ?? ''))) skip('board', label(tab, ''));
			else ok.push(tab);
			continue;
		}
		const connection = targets.connections.find(c => c.id === tab.connectionId);
		if (!connection) skip('connection', label(tab, ''));
		else if (tab.kind === 'console' && !targets.consoles.includes(tab.id ?? '')) skip('console', label(tab, ''));
		else if (tab.kind === 'file' && !targets.files.includes(tab.id ?? '')) skip('file', label(tab, ''));
		else if (tab.kind === 'virtual' && !targets.virtualViews.includes(tab.id ?? '')) skip('virtual', label(tab, ''));
		else if ((tab.kind === 'table' || tab.kind === 'diagram') && connection.sqlTables && !exists(targets.schemasOf(connection.id), tab.schema ?? '', tab.kind === 'table' ? tab.table : undefined))
			skip('table', [tab.schema, tab.table].filter(Boolean).join('.'));
		else ok.push(tab);
	}
	return { ok, skipped };
}

function exists(schemas: { name: string; tables: { name: string }[] }[] | undefined, schema: string, table: string | undefined): boolean {
	if (!schemas) return true;
	const found = schemas.find(s => s.name === schema);
	if (!found) return false;
	return table === undefined || found.tables.some(t => t.name === table);
}
