import { StreamLanguage, type StreamParser } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { sql } from '@codemirror/lang-sql';
import { c, cpp, csharp, dart, java, kotlin, scala } from '@codemirror/legacy-modes/mode/clike';
import { css, less, sCSS } from '@codemirror/legacy-modes/mode/css';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { go } from '@codemirror/legacy-modes/mode/go';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { protobuf } from '@codemirror/legacy-modes/mode/protobuf';
import { python } from '@codemirror/legacy-modes/mode/python';
import { r } from '@codemirror/legacy-modes/mode/r';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { swift } from '@codemirror/legacy-modes/mode/swift';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { html, xml } from '@codemirror/legacy-modes/mode/xml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { baseName } from '../../../shared/objectStorage';

/**
 * How the file tab shows a file, by its name and the type the store gave it: images, PDFs, audio and
 * video come from the local cache, Markdown is rendered, CSV and TSV become a table, everything
 * text-like is highlighted code. What it cannot tell is asked for (`probe`) and shown as text or bytes.
 */
export type FileView = 'image' | 'svg' | 'pdf' | 'video' | 'audio' | 'markdown' | 'table' | 'json' | 'code' | 'probe';

const IMAGE = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'bmp', 'ico', 'cur', 'apng']);
const VIDEO = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const AUDIO = new Set(['mp3', 'wav', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'flac', 'weba']);
const MARKDOWN = new Set(['md', 'markdown', 'mdown', 'mkd']);
const TABLE = new Set(['csv', 'tsv', 'tab']);
const JSON_FILES = new Set(['json', 'geojson', 'webmanifest', 'har']);

const legacy = (parser: StreamParser<unknown>): Extension => StreamLanguage.define(parser);

/** Highlighting per extension (and a few file names). */
const LANGUAGES: Record<string, () => Extension> = {
	js: () => javascript(),
	mjs: () => javascript(),
	cjs: () => javascript(),
	jsx: () => javascript({ jsx: true }),
	ts: () => javascript({ typescript: true }),
	mts: () => javascript({ typescript: true }),
	cts: () => javascript({ typescript: true }),
	tsx: () => javascript({ typescript: true, jsx: true }),
	vue: () => legacy(html),
	json: () => json(),
	jsonc: () => json(),
	json5: () => json(),
	sql: () => sql(),
	md: () => markdown(),
	markdown: () => markdown(),
	yaml: () => legacy(yaml),
	yml: () => legacy(yaml),
	xml: () => legacy(xml),
	svg: () => legacy(xml),
	plist: () => legacy(xml),
	xsd: () => legacy(xml),
	xsl: () => legacy(xml),
	csproj: () => legacy(xml),
	html: () => legacy(html),
	htm: () => legacy(html),
	xhtml: () => legacy(html),
	css: () => legacy(css),
	scss: () => legacy(sCSS),
	less: () => legacy(less),
	py: () => legacy(python),
	pyi: () => legacy(python),
	sh: () => legacy(shell),
	bash: () => legacy(shell),
	zsh: () => legacy(shell),
	env: () => legacy(shell),
	toml: () => legacy(toml),
	ini: () => legacy(properties),
	cfg: () => legacy(properties),
	conf: () => legacy(properties),
	properties: () => legacy(properties),
	dockerfile: () => legacy(dockerFile),
	go: () => legacy(go),
	rs: () => legacy(rust),
	c: () => legacy(c),
	h: () => legacy(c),
	cpp: () => legacy(cpp),
	cc: () => legacy(cpp),
	hpp: () => legacy(cpp),
	cs: () => legacy(csharp),
	java: () => legacy(java),
	kt: () => legacy(kotlin),
	kts: () => legacy(kotlin),
	scala: () => legacy(scala),
	dart: () => legacy(dart),
	rb: () => legacy(ruby),
	diff: () => legacy(diff),
	patch: () => legacy(diff),
	lua: () => legacy(lua),
	swift: () => legacy(swift),
	r: () => legacy(r),
	proto: () => legacy(protobuf),
	nginx: () => legacy(nginx),
	ps1: () => legacy(powerShell),
	psm1: () => legacy(powerShell),
};
/** Text without highlighting. */
const PLAIN = new Set(['txt', 'text', 'log', 'out', 'err', 'jsonl', 'ndjson', 'csv', 'tsv', 'lock', 'gitignore', 'dockerignore', 'editorconfig', 'license', 'readme', 'pem', 'crt', 'key', 'pub']);

/** `report.final.CSV` → `csv`; `Dockerfile` → `dockerfile`. */
export function extensionOf(key: string): string {
	const name = baseName(key).toLowerCase();
	if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot + 1) : dot === 0 ? name.slice(1) : name;
}

export function viewOf(key: string, contentType?: string): FileView {
	const ext = extensionOf(key);
	const type = (contentType ?? '').toLowerCase().split(';')[0].trim();
	if (ext === 'svg' || type === 'image/svg+xml') return 'svg';
	if (IMAGE.has(ext)) return 'image';
	if (ext === 'pdf' || type === 'application/pdf') return 'pdf';
	if (VIDEO.has(ext)) return 'video';
	if (AUDIO.has(ext)) return 'audio';
	if (MARKDOWN.has(ext) || type === 'text/markdown') return 'markdown';
	if (TABLE.has(ext) || type === 'text/csv' || type === 'text/tab-separated-values') return 'table';
	if (JSON_FILES.has(ext) || type === 'application/json') return 'json';
	if (ext in LANGUAGES || PLAIN.has(ext)) return 'code';
	if (type.startsWith('image/') && !/tiff|heic|heif|x-icon/.test(type)) return 'image';
	if (type.startsWith('video/')) return 'video';
	if (type.startsWith('audio/')) return 'audio';
	if (type.startsWith('text/') || /json|xml|yaml|javascript|x-sh/.test(type)) return 'code';
	return 'probe';
}

/** The highlighting for a file, or none (plain text). */
export const languageOf = (key: string): Extension => LANGUAGES[extensionOf(key)]?.() ?? [];

/** Views whose content comes from the local cache, by address. */
export const isMediaView = (view: FileView): boolean => view === 'image' || view === 'svg' || view === 'pdf' || view === 'video' || view === 'audio';
