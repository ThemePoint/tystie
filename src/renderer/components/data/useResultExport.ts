import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ClipboardCopy, Download } from 'lucide-vue-next';
import type { CellValue, Connection, ExportFormat, QueryResult } from '../../../shared/ipc';
import type { QueryParams } from '../../../shared/sqlParams';
import { formatRows } from '../../../shared/exporters';
import { isReadStatement } from '../../../shared/sqlStatements';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
import { formatCount } from '../../format';
import { cleanError } from '../query/useStatementRunner';
import { copyToClipboard } from '../../composables/useClipboard';
import { parseVector, vectorJson } from '../../../shared/vectors';

type Table = { schema: string; name: string };
type TextFormat = Exclude<ExportFormat, 'xlsx'>;

export const FILE_FORMATS: { id: ExportFormat; label: string }[] = [
	{ id: 'csv', label: 'CSV' },
	{ id: 'tsv', label: 'TSV' },
	{ id: 'xlsx', label: 'Excel (.xlsx)' },
	{ id: 'json', label: 'JSON' },
	{ id: 'xml', label: 'XML' },
	{ id: 'markdown', label: 'Markdown' },
	{ id: 'sql', label: 'SQL INSERT' },
];
const TEXT_FORMATS = FILE_FORMATS.filter((f): f is { id: TextFormat; label: string } => f.id !== 'xlsx');

/** The cells of a grid selection, columns included. */
export function pick(result: QueryResult, cells: (CellValue | undefined)[][], selection: { rows: number[]; cols: number[] } | null): { columns: string[]; rows: CellValue[][] } {
	if (!selection) return { columns: result.columns, rows: cells.map(r => r.map(v => v ?? null)) };
	return { columns: selection.cols.map(c => result.columns[c]), rows: selection.rows.map(r => selection.cols.map(c => cells[r]?.[c] ?? null)) };
}

/**
 * Exporting results to files (in main, with a save dialog) and copying selections in other formats.
 * A table or a statement that reads is run again for all rows (up to the export limit); anything else
 * exports the rows on screen.
 */
export function useResultExport() {
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();
	const notice = ref<string>('');
	let timer: ReturnType<typeof setTimeout> | undefined;
	function say(text: string): void {
		notice.value = text;
		clearTimeout(timer);
		timer = setTimeout(() => (notice.value = ''), 8000);
	}

	/** `schema`, `params`: the console's, for running `sql` again. */
	async function exportMenu(event: MouseEvent, target: { connection: Connection; name: string; result: QueryResult; sql?: string; table?: Table; schema?: string; params?: QueryParams }): Promise<void> {
		const rerun = !!target.sql && isReadStatement(target.sql, target.connection.engine);
		const items: ContextMenuItem[] = FILE_FORMATS.map(f => ({ id: f.id, label: t('export.as', { format: f.label }), icon: Download }));
		const format = (await showContextMenu(event, items)) as ExportFormat | null;
		if (!format) return;
		try {
			say(t('export.running'));
			const outcome = rerun
				? await window.api.connections.exportQuery(
						target.connection.id,
						target.sql!,
						format,
						target.name,
						target.table ? { ...target.table } : undefined,
						target.schema || target.params ? { schema: target.schema, params: target.params ? (JSON.parse(JSON.stringify(target.params)) as QueryParams) : undefined } : undefined,
					)
				: await window.api.connections.exportRows(
						target.connection.id,
						format,
						target.name,
						target.result.columns,
						target.result.rows.map(r => [...r]),
						target.table,
					);
			if (!outcome) return say('');
			const file = outcome.file.split(/[/\\]/).pop() ?? outcome.file;
			say(outcome.truncated ? t('export.truncated', { n: formatCount(outcome.rows), file }) : t('export.done', { n: formatCount(outcome.rows), file }, outcome.rows));
		} catch (err) {
			say(t('export.failed', { message: cleanError(err) }));
		}
	}

	/** Context menu entries for copying cells in a text format; ids are `copy:<format>`. */
	/** One „Copy as“ entry with the formats in a submenu. */
	const copyItems = (): ContextMenuItem[] => [{ id: 'copyAs', label: t('export.copyAsMenu'), icon: ClipboardCopy, children: TEXT_FORMATS.map(f => ({ id: `copy:${f.id}`, label: f.label })) }];

	/** Handles a `copy:<format>` choice (and `copyVector`, see vectorCopyItems); false for any other id. */
	function copyChoice(choice: string, connection: Connection, data: { columns: string[]; rows: CellValue[][] }, table?: Table, value?: CellValue): boolean {
		if (choice === 'copyVector') {
			const vector = parseVector(value);
			if (vector) void copyToClipboard(vectorJson(vector));
			return true;
		}
		if (!choice.startsWith('copy:')) return false;
		const format = choice.slice(5) as TextFormat;
		const label = TEXT_FORMATS.find(f => f.id === format)?.label ?? format;
		void copyToClipboard(formatRows(format, { ...data, engine: connection.engine, table }), t('clipboard.copiedRows', { n: formatCount(data.rows.length), format: label }, data.rows.length));
		return true;
	}

	/** „Copy as JSON array“ for a cell that holds a vector (pgvector, vector databases); none for other values. */
	const vectorCopyItems = (value: CellValue | undefined): ContextMenuItem[] => (parseVector(value) ? [{ id: 'copyVector', label: t('vector.value.copyJson'), icon: ClipboardCopy }] : []);

	return { notice, exportMenu, copyItems, copyChoice, vectorCopyItems };
}

/** Copy and export for a read-only result grid (consoles, virtual views). */
export function useGridActions(options: {
	connection: () => Connection;
	result: () => QueryResult | null;
	grid: () => { selection(): { rows: number[]; cols: number[] } | null; copySelection(): void } | null;
	name: () => string;
	/** The statement behind the result; run again for exports when it only reads. */
	sql: () => string | undefined;
	/** The schema and parameter values it ran with. */
	schema?: () => string | undefined;
	params?: () => QueryParams | undefined;
}) {
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();
	const exporter = useResultExport();

	async function cellMenu(event: MouseEvent, row: number, col: number): Promise<void> {
		const result = options.result();
		if (!result) return;
		const value = result.rows[row]?.[col];
		const choice = await showContextMenu(event, [{ id: 'copy', label: t('data.edit.copy'), icon: ClipboardCopy }, ...exporter.vectorCopyItems(value), ...exporter.copyItems()]);
		if (choice === 'copy') options.grid()?.copySelection();
		else if (choice) exporter.copyChoice(choice, options.connection(), pick(result, result.rows, options.grid()?.selection() ?? null), undefined, value);
	}
	function exportMenu(event: MouseEvent): void {
		const result = options.result();
		if (result) void exporter.exportMenu(event, { connection: options.connection(), name: options.name(), result, sql: options.sql(), schema: options.schema?.(), params: options.params?.() });
	}
	return { notice: exporter.notice, cellMenu, exportMenu };
}
