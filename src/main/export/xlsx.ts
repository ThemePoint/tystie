import { crc32, createDeflateRaw, deflateRawSync, type DeflateRaw } from 'node:zlib';
import type { FileHandle } from 'node:fs/promises';
import type { CellValue } from '../../shared/ipc';
import { NUMBER, numericColumns, type ExportTable } from '../../shared/exporters';

/**
 * A minimal .xlsx (one sheet, bold header row, frozen first row): the XML parts of an Office Open
 * workbook in a ZIP archive. Enough for Excel, Numbers and LibreOffice; no dependency needed.
 */

const xml = (value: string): string =>
	value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		// Control characters are not allowed in XML 1.0.
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** A, B, …, Z, AA, … */
function columnName(index: number): string {
	let name = '';
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
	return name;
}

const row = (cells: (string | null)[], r: number, header: boolean, numeric: boolean[]): string =>
	`<row r="${r}">${cells
		.map((value, c) => {
			if (value === null || value === undefined) return '';
			const ref = `${columnName(c)}${r}`;
			if (!header && numeric[c]) return `<c r="${ref}"><v>${value}</v></c>`;
			return `<c r="${ref}" t="inlineStr"${header ? ' s="1"' : ''}><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
		})
		.join('')}</row>`;
const SHEET_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData>`;
const SHEET_TAIL = '</sheetData></worksheet>';

function sheet(t: ExportTable): string {
	const numeric = numericColumns(t);
	const rows = [row(t.columns, 1, true, numeric), ...t.rows.map((cells, i) => row(cells, i + 2, false, numeric))].join('');
	return `${SHEET_HEAD}${rows}${SHEET_TAIL}`;
}

const PARTS = {
	'[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
	'_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
	'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Export" sheetId="1" r:id="rId1"/></sheets></workbook>`,
	'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
	'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`,
};

const localHeader = (nameBytes: Buffer, crc: number, packed: number, size: number): Buffer => {
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x0800, 6); // UTF-8 names
	local.writeUInt16LE(8, 8); // deflate
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(packed, 18);
	local.writeUInt32LE(size, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	return local;
};
const centralEntry = (nameBytes: Buffer, crc: number, packed: number, size: number, offset: number): Buffer => {
	const entry = Buffer.alloc(46);
	entry.writeUInt32LE(0x02014b50, 0);
	entry.writeUInt16LE(20, 4);
	entry.writeUInt16LE(20, 6);
	entry.writeUInt16LE(0x0800, 8);
	entry.writeUInt16LE(8, 10);
	entry.writeUInt32LE(crc, 16);
	entry.writeUInt32LE(packed, 20);
	entry.writeUInt32LE(size, 24);
	entry.writeUInt16LE(nameBytes.length, 28);
	entry.writeUInt32LE(offset, 42);
	return entry;
};
const endRecord = (files: number, directory: number, offset: number): Buffer => {
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files, 8);
	end.writeUInt16LE(files, 10);
	end.writeUInt32LE(directory, 12);
	end.writeUInt32LE(offset, 16);
	return end;
};

/** ZIP archive (deflate) of the given files. */
function zip(files: [string, Buffer][]): Buffer {
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const [name, data] of files) {
		const nameBytes = Buffer.from(name, 'utf8');
		const packed = deflateRawSync(data);
		const crc = crc32(data);
		const local = localHeader(nameBytes, crc, packed.length, data.length);
		locals.push(local, nameBytes, packed);
		central.push(centralEntry(nameBytes, crc, packed.length, data.length, offset), nameBytes);
		offset += local.length + nameBytes.length + packed.length;
	}
	const directory = Buffer.concat(central);
	return Buffer.concat([...locals, directory, endRecord(files.length, directory.length, offset)]);
}

export function toXlsx(t: ExportTable): Buffer {
	const files: [string, Buffer][] = [...Object.entries(PARTS).map(([name, content]) => [name, Buffer.from(content, 'utf8')] as [string, Buffer]), ['xl/worksheets/sheet1.xml', Buffer.from(sheet(t), 'utf8')]];
	return zip(files);
}

/** Rows a sheet holds below its header (Excel's limit is 1,048,576 rows). */
export const XLSX_MAX_ROWS = 1_048_575;
/** Sizes in a ZIP without ZIP64 are 32 bit. */
const ZIP_MAX_BYTES = 0xffff_ffff;

/**
 * The same workbook written to a file while the rows arrive (exports streamed from a cursor): the small
 * parts first, then the sheet deflated chunk by chunk; its local header is filled in at the end.
 * `rows` returns false once the sheet is full (Excel's row limit or 4 GB uncompressed).
 */
export class XlsxStream {
	private position: number = 0;
	private central: Buffer[] = [];
	private sheetAt: number = 0;
	private crc: number = 0;
	private size: number = 0;
	private packed: number = 0;
	private written: number = 0;
	private readonly deflate: DeflateRaw = createDeflateRaw();
	private readonly out: Buffer[] = [];
	private readonly name: Buffer = Buffer.from('xl/worksheets/sheet1.xml', 'utf8');

	constructor(private readonly file: FileHandle) {
		this.deflate.on('data', (chunk: Buffer) => this.out.push(chunk));
	}

	private async write(data: Buffer): Promise<void> {
		await this.file.write(data, 0, data.length, this.position);
		this.position += data.length;
	}

	private async drain(): Promise<void> {
		const data = Buffer.concat(this.out.splice(0));
		this.packed += data.length;
		await this.write(data);
	}

	private async sheet(text: string): Promise<void> {
		const data = Buffer.from(text, 'utf8');
		this.crc = crc32(data, this.crc);
		this.size += data.length;
		this.deflate.write(data);
		await new Promise<void>(resolve => this.deflate.flush(() => resolve()));
		await this.drain();
	}

	async begin(columns: string[]): Promise<void> {
		for (const [name, content] of Object.entries(PARTS)) {
			const nameBytes = Buffer.from(name, 'utf8');
			const data = Buffer.from(content, 'utf8');
			const packed = deflateRawSync(data);
			const crc = crc32(data);
			this.central.push(centralEntry(nameBytes, crc, packed.length, data.length, this.position), nameBytes);
			await this.write(Buffer.concat([localHeader(nameBytes, crc, packed.length, data.length), nameBytes, packed]));
		}
		this.sheetAt = this.position;
		await this.write(Buffer.concat([localHeader(this.name, 0, 0, 0), this.name]));
		await this.sheet(SHEET_HEAD + row(columns, 1, true, []));
	}

	/** Adds rows; values marked numeric are written as numbers when they look like one. */
	async rows(rows: CellValue[][], numeric: boolean[]): Promise<boolean> {
		const room = XLSX_MAX_ROWS - this.written;
		const take = rows.slice(0, Math.max(0, room));
		const text = take
			.map((cells, i) =>
				row(
					cells,
					this.written + i + 2,
					false,
					numeric.map((n, c) => n && cells[c] !== null && cells[c] !== undefined && NUMBER.test(cells[c] ?? '')),
				),
			)
			.join('');
		if (this.size + Buffer.byteLength(text) + SHEET_TAIL.length > ZIP_MAX_BYTES) return false;
		await this.sheet(text);
		this.written += take.length;
		return take.length === rows.length && this.written < XLSX_MAX_ROWS;
	}

	async end(): Promise<void> {
		const tail = Buffer.from(SHEET_TAIL, 'utf8');
		this.crc = crc32(tail, this.crc);
		this.size += tail.length;
		const ended = new Promise<void>(resolve => this.deflate.once('end', () => resolve()));
		this.deflate.end(tail);
		await ended;
		await this.drain();
		// The sheet's local header, now that its checksum and sizes are known.
		await this.file.write(localHeader(this.name, this.crc, this.packed, this.size), 0, 30, this.sheetAt);
		this.central.push(centralEntry(this.name, this.crc, this.packed, this.size, this.sheetAt), this.name);
		const directory = Buffer.concat(this.central);
		const offset = this.position;
		await this.write(Buffer.concat([directory, endRecord(this.central.length / 2, directory.length, offset)]));
	}
}
