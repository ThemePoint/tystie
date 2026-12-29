import { computed, reactive, ref } from 'vue';
import type { QueryConsole, QueryConsoleInput, QueryFile } from '../../shared/ipc';
import type { ParamSpec } from '../../shared/paramSpecs';
import { useExplorer } from './useExplorer';

/** Text of a query file as edited, next to what is on disk. */
interface FileBuffer {
	content: string;
	saved: string;
}

const consoles = ref<QueryConsole[]>([]);
const files = ref<QueryFile[]>([]);
const buffers = reactive(new Map<string, FileBuffer>());
/** Console text waiting for its (debounced) save. */
const pendingConsoles = new Map<string, ReturnType<typeof setTimeout>>();
const SAVE_DELAY_MS = 600;

const explorer = useExplorer();

async function load(): Promise<void> {
	[consoles.value, files.value] = await Promise.all([window.api.consoles.list(), window.api.queryFiles.list()]);
}

function reset(): void {
	for (const timer of pendingConsoles.values()) clearTimeout(timer);
	pendingConsoles.clear();
	consoles.value = [];
	files.value = [];
	buffers.clear();
}

const consolesOf = (connectionId: string): QueryConsole[] => consoles.value.filter(c => c.connectionId === connectionId).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
const filesOf = (connectionId: string): QueryFile[] => files.value.filter(f => f.connectionId === connectionId).sort((a, b) => a.name.localeCompare(b.name));

function upsertConsole(saved: QueryConsole): void {
	const index = consoles.value.findIndex(c => c.id === saved.id);
	if (index >= 0) consoles.value[index] = saved;
	else consoles.value = [...consoles.value, saved];
}

/** "Console", "Console 2", … whichever is free for this connection. */
function freeName(connectionId: string, base: string): string {
	const taken = new Set(consolesOf(connectionId).map(c => c.name));
	for (let n = 1; ; n++) {
		const name = n === 1 ? base : `${base} ${n}`;
		if (!taken.has(name)) return name;
	}
}

/** `schema`: the console runs there (unqualified names resolve in it); `params`: typed parameters (from a snippet). */
async function newConsole(connectionId: string, base: string, sql: string = '', schema?: string, params?: ParamSpec[]): Promise<QueryConsole> {
	const created = await window.api.consoles.save({ connectionId, name: freeName(connectionId, base), sql, ...(schema ? { schema } : {}), ...(params?.length ? { params: JSON.parse(JSON.stringify(params)) as ParamSpec[] } : {}) });
	upsertConsole(created);
	explorer.selectDocument({ kind: 'console', id: created.id, connectionId });
	return created;
}

/** Opens the connection's most recently edited console, or a new one. */
async function openConsole(connectionId: string, base: string): Promise<void> {
	const latest = consolesOf(connectionId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
	if (latest) explorer.selectDocument({ kind: 'console', id: latest.id, connectionId });
	else await newConsole(connectionId, base);
}

/** What the vault keeps of a console (everything but the time it was saved). */
const inputOf = (c: QueryConsole): QueryConsoleInput => ({
	id: c.id,
	connectionId: c.connectionId,
	name: c.name,
	sql: c.sql,
	...(c.schema ? { schema: c.schema } : {}),
	...(c.params?.length ? { params: JSON.parse(JSON.stringify(c.params)) as ParamSpec[] } : {}),
});

/** Updates the text right away and saves it to the vault shortly after typing stops. */
function editConsole(id: string, sql: string): void {
	const current = consoles.value.find(c => c.id === id);
	if (!current) return;
	upsertConsole({ ...current, sql });
	clearTimeout(pendingConsoles.get(id));
	pendingConsoles.set(
		id,
		setTimeout(() => {
			pendingConsoles.delete(id);
			const latest = consoles.value.find(c => c.id === id);
			if (latest) void window.api.consoles.save(inputOf(latest)).then(upsertConsole);
		}, SAVE_DELAY_MS),
	);
}

async function renameConsole(id: string, name: string): Promise<void> {
	const current = consoles.value.find(c => c.id === id);
	if (!current || !name.trim() || name.trim() === current.name) return;
	upsertConsole(await window.api.consoles.save({ ...inputOf(current), name: name.trim() }));
}

/** Changes the schema the console runs in; undefined: the connection's default. */
async function setConsoleSchema(id: string, schema: string | undefined): Promise<void> {
	const current = consoles.value.find(c => c.id === id);
	if (!current || (current.schema ?? undefined) === schema) return;
	const next: QueryConsole = { ...current, schema };
	if (!schema) delete next.schema;
	upsertConsole(next);
	upsertConsole(await window.api.consoles.save(inputOf(next)));
}

async function deleteConsole(id: string): Promise<void> {
	clearTimeout(pendingConsoles.get(id));
	pendingConsoles.delete(id);
	consoles.value = await window.api.consoles.remove(id);
	if (explorer.selectedDocument.value?.id === id) explorer.selectedDocument.value = null;
}

// ---- query files ----

function upsertFile(file: QueryFile): void {
	files.value = [...files.value.filter(f => f.id !== file.id), file];
}

/** Shows the open dialog and opens the chosen file for `connectionId`. */
async function openFile(connectionId: string): Promise<void> {
	const opened = await window.api.queryFiles.open(connectionId);
	if (!opened) return;
	upsertFile(opened.file);
	buffers.set(opened.file.id, { content: opened.content, saved: opened.content });
	explorer.selectDocument({ kind: 'file', id: opened.file.id, connectionId });
}

/** Reads a file from disk unless it is already open (with possibly unsaved edits). */
async function ensureFile(id: string): Promise<void> {
	if (buffers.has(id)) return;
	const { content } = await window.api.queryFiles.read(id);
	buffers.set(id, { content, saved: content });
}

function editFile(id: string, content: string): void {
	const buffer = buffers.get(id);
	if (buffer) buffer.content = content;
}

async function saveFile(id: string): Promise<void> {
	const buffer = buffers.get(id);
	if (!buffer) return;
	const content = buffer.content;
	await window.api.queryFiles.write(id, content);
	buffer.saved = content;
}

/** Writes text to a new file chosen in the save dialog and opens it. */
async function saveAsFile(connectionId: string, content: string, suggestedName: string): Promise<void> {
	const file = await window.api.queryFiles.saveAs(connectionId, content, suggestedName);
	if (!file) return;
	upsertFile(file);
	buffers.set(file.id, { content, saved: content });
	explorer.selectDocument({ kind: 'file', id: file.id, connectionId });
}

async function forgetFile(id: string): Promise<void> {
	files.value = await window.api.queryFiles.forget(id);
	buffers.delete(id);
	if (explorer.selectedDocument.value?.id === id) explorer.selectedDocument.value = null;
}

const isDirty = (id: string): boolean => {
	const buffer = buffers.get(id);
	return !!buffer && buffer.content !== buffer.saved;
};

const selectedConsole = computed(() => {
	const doc = explorer.selectedDocument.value;
	return doc?.kind === 'console' ? (consoles.value.find(c => c.id === doc.id) ?? null) : null;
});
const selectedFile = computed(() => {
	const doc = explorer.selectedDocument.value;
	return doc?.kind === 'file' ? (files.value.find(f => f.id === doc.id) ?? null) : null;
});

export function useQueryDocs() {
	return {
		consoles,
		files,
		buffers,
		load,
		reset,
		consolesOf,
		filesOf,
		newConsole,
		openConsole,
		editConsole,
		renameConsole,
		setConsoleSchema,
		deleteConsole,
		openFile,
		ensureFile,
		editFile,
		saveFile,
		saveAsFile,
		forgetFile,
		isDirty,
		selectedConsole,
		selectedFile,
		reveal: (id: string): Promise<void> => window.api.queryFiles.reveal(id),
	};
}
