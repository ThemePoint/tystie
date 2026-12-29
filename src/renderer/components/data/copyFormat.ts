import { ref, watch } from 'vue';
import type { CellValue, ExportFormat } from '../../../shared/ipc';
import type { PlatformId } from '../../../shared/platforms';
import { formatRows } from '../../../shared/exporters';

/**
 * What ⌘C and „Copy“ put on the clipboard, like DataGrip's data extractor: one format for every
 * result grid, chosen in the result footer and kept between sessions.
 */
export type CopyFormat = Exclude<ExportFormat, 'xlsx'>;

export const COPY_FORMATS: { id: CopyFormat; label: string }[] = [
	{ id: 'csv', label: 'CSV' },
	{ id: 'tsv', label: 'TSV' },
	{ id: 'json', label: 'JSON' },
	{ id: 'xml', label: 'XML' },
	{ id: 'markdown', label: 'Markdown' },
	{ id: 'sql', label: 'SQL INSERT' },
];

const FORMAT_KEY = 'querynook.copyFormat';
const HEADER_KEY = 'querynook.copyHeader';
const saved = localStorage.getItem(FORMAT_KEY);

/** Default TSV without header: what spreadsheets paste, as before. */
export const copyFormat = ref<CopyFormat>(COPY_FORMATS.some(f => f.id === saved) ? (saved as CopyFormat) : 'tsv');
export const copyHeader = ref<boolean>(localStorage.getItem(HEADER_KEY) === '1');
watch(copyFormat, value => localStorage.setItem(FORMAT_KEY, value));
watch(copyHeader, value => localStorage.setItem(HEADER_KEY, value ? '1' : '0'));

/** Only TSV and CSV can leave out the column names; the other formats carry them anyway. */
export const headerOptional = (format: CopyFormat): boolean => format === 'tsv' || format === 'csv';

export const copyFormatLabel = (format: CopyFormat): string => COPY_FORMATS.find(f => f.id === format)?.label ?? format;

/** Cells as clipboard text; `table` names the INSERT target. Without a trailing line break, so a single value pastes as itself. */
export function copyText(data: { columns: string[]; rows: CellValue[][] }, context: { engine: PlatformId; table?: { schema: string; name: string } }, format: CopyFormat = copyFormat.value, header: boolean = copyHeader.value): string {
	const text = formatRows(format, { ...data, ...context }, { header: header || !headerOptional(format) });
	return text.replace(/\r?\n$/, '');
}
