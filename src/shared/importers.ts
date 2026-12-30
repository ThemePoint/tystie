import { parseConnectionUrl } from './connectionUrl';
import { CATEGORY_COLORS, type CategoryColor, type DbEngine, type Environment, type EnvironmentDef } from './ipc';

/**
 * Data sources from other tools → connections. Only what describes the connection is taken over
 * (engine, host, port, database, user, options); passwords stay where they are (DataGrip keeps them in
 * the keychain, DBeaver encrypts them with a key everyone knows), except in a URL the user pastes.
 */

export type ImportTool = 'datagrip' | 'dbeaver' | 'pgadmin' | 'url' | 'querynook' | 'cloud';

// ---- Cloud: databases found through the providers' CLIs (gcloud, aws, az) ----

export const CLOUD_IMPORT_PROVIDERS = ['gcp', 'aws', 'azure'] as const;
export type CloudImportProvider = (typeof CLOUD_IMPORT_PROVIDERS)[number];

/** What can be searched in: a GCP project, an AWS profile, an Azure subscription. */
export interface CloudScope {
	id: string;
	label: string;
}

/** Whether a provider's CLI is there and signed in, and where it could search. */
export interface CloudImportStatus {
	provider: CloudImportProvider;
	state: 'ready' | 'missing' | 'loggedOut' | 'error';
	/** The signed-in account, as the CLI names it (shown, never sent anywhere). */
	account?: string;
	scopes: CloudScope[];
	/** The CLI's current project / profile / subscription. */
	defaultScope?: string;
	/** AWS: the region of the default profile, and the regions the account has enabled (read from the account, not a fixed list). */
	defaultRegion?: string;
	regions?: string[];
	/** Shown when the CLI is missing or signed out. */
	command?: string;
	/** state 'error': the CLI's last line. */
	message?: string;
}

export interface CloudScanRequest {
	provider: CloudImportProvider;
	/** Project ids, profile names or subscription ids; GCP may search several at once. */
	scopes: string[];
	/** AWS only: a region, or ALL_REGIONS. */
	region?: string;
}

/** Searched at most at once (GCP "all projects"). */
export const CLOUD_SCAN_MAX_SCOPES = 50;

/** AWS: searches every region the account has enabled. */
export const ALL_REGIONS = '*';

/** Marks a file written by the app's own export; files from its old name (QueryNook) are read too. */
export const EXPORT_FORMAT = 'tystie.connections';
const LEGACY_EXPORT_FORMATS = ['querynook.connections'];

export interface ImportCandidate {
	/** Unique within its source. */
	key: string;
	name: string;
	engine: DbEngine;
	host?: string;
	port?: number;
	database: string;
	user: string;
	filePath?: string;
	params?: Record<string, string>;
	environment?: Environment;
	readOnly?: boolean;
	/** Folder or group in the other tool; tystie's own files: the category's name. */
	folder?: string;
	/** tystie's own files: the category's colour, for creating it. */
	folderColor?: CategoryColor;
	/** tystie's own files: where this connection's secrets are in the sealed part (`ImportSource.secrets`). */
	secretRef?: string;
	/** Only from a pasted URL that contains one. */
	password?: string;
	/** Only from tystie's own export: kept as they were. */
	auth?: string;
	cloud?: unknown;
	proxy?: unknown;
	/** Cloud object storage: how many buckets the account sees there (shown beside the name). */
	buckets?: number;
}

export interface ImportSource {
	tool: ImportTool;
	/** e.g. "DataGrip 2025.2"; set by whoever found the file. */
	label: string;
	/** Where it came from, shortened (~/…); empty for pasted text. */
	path: string;
	candidates: ImportCandidate[];
	/** Entries left out: unsupported databases, unreadable URLs. */
	skipped: number;
	/** tystie's own files: passwords and other secrets, encrypted with a password chosen at export. */
	secrets?: SealedSecrets;
	/** Data sources of several JetBrains projects, put together: the IDE and how many projects (the label is built from them). */
	projects?: { ide: string; count: number };
	/** tystie's own files: the environments the connections use, for creating missing ones. */
	environments?: EnvironmentDef[];
}

/** Secrets in an export file: AES-256-GCM, the key derived from the file password with scrypt (all base64). */
export interface SealedSecrets {
	kdf: 'scrypt';
	salt: string;
	iv: string;
	tag: string;
	data: string;
}

const isSealed = (v: unknown): v is SealedSecrets => {
	const o = v as Record<string, unknown> | null;
	return !!o && o.kdf === 'scrypt' && ['salt', 'iv', 'tag', 'data'].every(k => typeof o[k] === 'string');
};

/** Driver or provider names of the tools → our engines. */
function engineOf(driver: string): DbEngine | null {
	const d = driver.toLowerCase();
	if (/cockroach/.test(d)) return 'cockroachdb';
	if (/clickhouse/.test(d)) return 'clickhouse';
	if (/motherduck/.test(d)) return 'motherduck';
	if (/duckdb/.test(d)) return 'duckdb';
	if (/oracle/.test(d)) return 'oracle';
	if (/snowflake/.test(d)) return 'snowflake';
	if (/bigquery/.test(d)) return 'bigquery';
	if (/databricks|spark/.test(d)) return 'databricks';
	if (/athena/.test(d)) return 'athena';
	if (/trino|starburst/.test(d)) return 'trino';
	if (/presto/.test(d)) return 'presto';
	if (/docdb|documentdb/.test(d)) return 'documentdb';
	if (/mongo/.test(d)) return 'mongodb';
	if (/valkey/.test(d)) return 'valkey';
	if (/dragonfly/.test(d)) return 'dragonfly';
	if (/redis/.test(d)) return 'redis';
	if (/memcache/.test(d)) return 'memcached';
	if (/etcd/.test(d)) return 'etcd';
	if (/consul/.test(d)) return 'consul';
	if (/scylla/.test(d)) return 'scylladb';
	if (/cassandra/.test(d)) return 'cassandra';
	if (/dynamo/.test(d)) return 'dynamodb';
	if (/couchbase/.test(d)) return 'couchbase';
	if (/redshift/.test(d)) return 'redshift';
	if (/greenplum/.test(d)) return 'greenplum';
	if (/timescale/.test(d)) return 'timescaledb';
	if (/yugabyte/.test(d)) return 'yugabytedb';
	if (/alloydb/.test(d)) return 'alloydb';
	if (/neon/.test(d)) return 'neon';
	if (/supabase/.test(d)) return 'supabase';
	if (/tidb/.test(d)) return 'tidb';
	if (/planetscale/.test(d)) return 'planetscale';
	if (/singlestore|memsql/.test(d)) return 'singlestore';
	if (/libsql|turso/.test(d)) return 'libsql';
	// On PostgreSQL's or MySQL's protocol: before those, their drivers are named after the product (crate-jdbc, questdb).
	if (/questdb/.test(d)) return 'questdb';
	if (/crate/.test(d)) return 'cratedb';
	if (/materialize/.test(d)) return 'materialize';
	if (/risingwave/.test(d)) return 'risingwave';
	if (/paradedb/.test(d)) return 'paradedb';
	if (/starrocks/.test(d)) return 'starrocks';
	if (/doris/.test(d)) return 'doris';
	if (/vitess|vtgate/.test(d)) return 'vitess';
	if (/postgres|pgjdbc|^pg$/.test(d)) return 'postgres';
	if (/mysql|mariadb/.test(d)) return 'mysql';
	if (/sqlserver|mssql|jtds|azure\.sql|azure_sql/.test(d)) return 'sqlserver';
	if (/sqlite/.test(d)) return 'sqlite';
	return null;
}

const port = (value: unknown): number | undefined => {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
};
const str = (value: unknown): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

/** A JDBC or plain connection URL as a candidate (fields not in the URL stay empty). */
function fromUrl(url: string, key: string, name: string): ImportCandidate | null {
	const sqlite = /^(?:jdbc:)?sqlite:(?:\/\/)?(.+)$/i.exec(url.trim());
	if (sqlite) {
		const file = sqlite[1].replace(/\?.*$/, '');
		// Paths with IDE variables ($PROJECT_DIR$) can not be resolved here.
		if (file.includes('$') || !file.startsWith('/')) return null;
		return { key, name, engine: 'sqlite', database: '', user: '', filePath: file };
	}
	const fields = parseConnectionUrl(url);
	if (!fields) return null;
	return {
		key,
		name,
		engine: fields.engine,
		host: fields.host,
		port: port(fields.port),
		database: fields.database,
		user: fields.user,
		params: Object.keys(fields.params).length ? fields.params : undefined,
		password: fields.password || undefined,
	};
}

// ---------------------------------------------------------------- DataGrip / IntelliJ

const xmlDecode = (s: string): string =>
	s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
		const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
		if (named[e.toLowerCase()]) return named[e.toLowerCase()];
		return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
	});
const attr = (tag: string, name: string): string => {
	const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
	return m ? xmlDecode(m[1]) : '';
};
const element = (body: string, name: string): string => {
	const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body);
	return m ? xmlDecode(m[1].trim()) : '';
};
function dataSources(xml: string): { tag: string; body: string }[] {
	const out: { tag: string; body: string }[] = [];
	const re = /<data-source\b([^>]*?)(\/>|>([\s\S]*?)<\/data-source>)/g;
	for (let m = re.exec(xml); m; m = re.exec(xml)) out.push({ tag: m[1], body: m[3] ?? '' });
	return out;
}

/** `dataSources.xml` (plus `dataSources.local.xml` for the user names), or DataGrip's "Export to Clipboard". */
export function parseDataGrip(xml: string, localXml: string = ''): Omit<ImportSource, 'label' | 'path'> {
	const users = new Map<string, string>();
	for (const ds of dataSources(localXml)) {
		const user = element(ds.body, 'user-name');
		if (user) users.set(attr(ds.tag, 'uuid') || attr(ds.tag, 'name'), user);
	}
	const candidates: ImportCandidate[] = [];
	let skipped = 0;
	for (const [i, ds] of dataSources(xml).entries()) {
		const name = attr(ds.tag, 'name') || `Data source ${i + 1}`;
		const uuid = attr(ds.tag, 'uuid');
		const url = element(ds.body, 'jdbc-url');
		const driver = `${element(ds.body, 'driver-ref')} ${element(ds.body, 'jdbc-driver')} ${url}`;
		const candidate = engineOf(driver) ? fromUrl(url, uuid || String(i), name) : null;
		if (!candidate) {
			skipped++;
			continue;
		}
		candidate.user = users.get(uuid) || users.get(name) || element(ds.body, 'user-name') || candidate.user;
		if (attr(ds.tag, 'read-only') === 'true' || element(ds.body, 'read-only') === 'true') candidate.readOnly = true;
		const group = attr(ds.tag, 'group-name') || element(ds.body, 'group-name');
		if (group) candidate.folder = group;
		candidates.push(candidate);
	}
	return { tool: 'datagrip', candidates, skipped };
}

// ---------------------------------------------------------------- DBeaver

const DBEAVER_TYPES: Record<string, Environment> = { dev: 'development', test: 'test', prod: 'production' };

/** `data-sources.json` of a DBeaver workspace. */
export function parseDbeaver(json: string): Omit<ImportSource, 'label' | 'path'> {
	const data = JSON.parse(json) as { connections?: Record<string, Record<string, unknown>> };
	const candidates: ImportCandidate[] = [];
	let skipped = 0;
	for (const [key, c] of Object.entries(data.connections ?? {})) {
		const config = (c.configuration ?? {}) as Record<string, unknown>;
		const engine = engineOf(`${str(c.provider)} ${str(c.driver)}`);
		const name = str(c.name) || key;
		if (!engine) {
			skipped++;
			continue;
		}
		let candidate: ImportCandidate | null;
		if (engine === 'sqlite') {
			const file = str(config.database) || str(config.url).replace(/^jdbc:sqlite:/i, '');
			candidate = file.startsWith('/') ? { key, name, engine, database: '', user: '', filePath: file } : null;
		} else if (str(config.host)) {
			candidate = { key, name, engine, host: str(config.host), port: port(config.port), database: str(config.database), user: str(config.user) };
		} else candidate = str(config.url) ? fromUrl(str(config.url), key, name) : null;
		if (!candidate) {
			skipped++;
			continue;
		}
		const environment = DBEAVER_TYPES[str(config.type)];
		if (environment) candidate.environment = environment;
		if (c['read-only'] === true) candidate.readOnly = true;
		if (str(c.folder)) candidate.folder = str(c.folder);
		candidates.push(candidate);
	}
	return { tool: 'dbeaver', candidates, skipped };
}

// ---------------------------------------------------------------- pgAdmin

/** A `servers.json` exported from pgAdmin (Tools → Import/Export Servers). */
export function parsePgAdmin(json: string): Omit<ImportSource, 'label' | 'path'> {
	const data = JSON.parse(json) as { Servers?: Record<string, Record<string, unknown>> };
	const candidates: ImportCandidate[] = [];
	let skipped = 0;
	for (const [key, s] of Object.entries(data.Servers ?? {})) {
		if (!str(s.Host)) {
			skipped++;
			continue;
		}
		const sslmode = str(s.SSLMode);
		candidates.push({
			key,
			name: str(s.Name) || str(s.Host),
			engine: 'postgres',
			host: str(s.Host),
			port: port(s.Port),
			database: str(s.MaintenanceDB),
			user: str(s.Username),
			params: sslmode && sslmode !== 'prefer' ? { sslmode } : undefined,
			folder: str(s.Group) && str(s.Group) !== 'Servers' ? str(s.Group) : undefined,
		});
	}
	return { tool: 'pgadmin', candidates, skipped };
}

// ---------------------------------------------------------------- URLs and detection

/** One connection URL per line (blank lines and # comments ignored). */
export function parseUrls(text: string): Omit<ImportSource, 'label' | 'path'> {
	const candidates: ImportCandidate[] = [];
	let skipped = 0;
	for (const [i, line] of text.split(/\r?\n/).entries()) {
		const url = line.trim();
		if (!url || url.startsWith('#')) continue;
		const candidate = fromUrl(url, String(i), '');
		if (!candidate) {
			skipped++;
			continue;
		}
		candidate.name = candidate.filePath ? candidate.filePath.split('/').pop()! : [candidate.database, candidate.host].filter(Boolean).join('@') || candidate.host || 'Connection';
		candidates.push(candidate);
	}
	return { tool: 'url', candidates, skipped };
}

/** Recognizes the format by its content; null when it is none of them. */
/**
 * A file from tystie's export; main validates every connection again. Since version 2 it can carry
 * category colours, environments and (sealed) secrets.
 */
export function parseOwnExport(data: Record<string, unknown>): Omit<ImportSource, 'label' | 'path'> {
	const list = Array.isArray(data.connections) ? (data.connections as Record<string, unknown>[]) : [];
	const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
	const colors = new Map<string, CategoryColor>();
	for (const c of Array.isArray(data.categories) ? (data.categories as Record<string, unknown>[]) : []) {
		const name = str(c?.name);
		const color = str(c?.color) as CategoryColor | undefined;
		if (name && color && (CATEGORY_COLORS as readonly string[]).includes(color)) colors.set(name, color);
	}
	const candidates: ImportCandidate[] = [];
	let skipped = 0;
	list.forEach((c, i) => {
		const engine = str(c.engine) as DbEngine | undefined;
		if (!engine || typeof c !== 'object') return void skipped++;
		candidates.push({
			key: `qn-${i}`,
			name: str(c.name) ?? '',
			engine,
			host: str(c.host),
			port: typeof c.port === 'number' ? c.port : undefined,
			database: str(c.database) ?? '',
			user: str(c.user) ?? '',
			filePath: str(c.filePath),
			params: c.params && typeof c.params === 'object' ? (c.params as Record<string, string>) : undefined,
			environment: str(c.environment) as Environment | undefined,
			readOnly: c.readOnly === true,
			folder: str(c.category),
			folderColor: str(c.category) ? colors.get(str(c.category) as string) : undefined,
			secretRef: str(c.secret),
			auth: str(c.auth),
			// Never written by the export; a hand-written file (e.g. for local test databases) may carry one.
			password: str(c.password),
			cloud: c.cloud,
			proxy: c.proxy,
		});
	});
	return {
		tool: 'querynook',
		candidates,
		skipped,
		...(isSealed(data.secrets) ? { secrets: data.secrets } : {}),
		...(Array.isArray(data.environments) ? { environments: (data.environments as EnvironmentDef[]).filter(e => e && typeof e.id === 'string').slice(0, 100) } : {}),
	};
}

export function parseAny(text: string, localXml: string = ''): Omit<ImportSource, 'label' | 'path'> | null {
	const trimmed = text.trim();
	if (/<data-source\b/.test(trimmed)) return parseDataGrip(trimmed, localXml);
	if (trimmed.startsWith('{')) {
		try {
			const data = JSON.parse(trimmed) as Record<string, unknown>;
			if (data.format === EXPORT_FORMAT || LEGACY_EXPORT_FORMATS.includes(String(data.format))) return parseOwnExport(data);
			if (data.connections) return parseDbeaver(trimmed);
			if (data.Servers) return parsePgAdmin(trimmed);
		} catch {
			return null;
		}
		return null;
	}
	const urls = parseUrls(trimmed);
	return urls.candidates.length ? urls : null;
}
