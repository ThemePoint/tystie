import { z } from 'zod';
import { COPILOT_CHATS_MAX, COPILOT_MODEL_MAX, COPILOT_PROVIDERS, COPILOT_URL_MAX } from '../../shared/copilot';
import {
	CATEGORY_COLORS,
	CATEGORY_NAME_MAX,
	DB_ENGINES,
	OBJECT_KINDS,
	type Account,
	type Category,
	type Connection,
	type Preferences,
	THEMES,
	AUTO_LOCK_MINUTES,
	type AutoLockMinutes,
	DEFAULT_ENVIRONMENTS,
	ENVIRONMENT_SHORT_MAX,
	type EnvironmentDef,
	SSH_AUTH_KINDS,
	TLS_MODES,
} from '../../shared/ipc';
import { isTlsSupported, sshUnsupported, tlsSupport } from '../../shared/connectionSecurity';
import {
	GCP_NAME_PATTERN,
	GCP_PROJECT_PATTERN,
	GCP_REGION_PATTERN,
	GCP_ZONE_PATTERN,
	KUBE_SECRET_KEY_PATTERN,
	KUBE_SECRET_PATTERN,
	KUBE_SELECTOR_PATTERN,
	SSM_INSTANCE_ID_PATTERN,
	SSM_INSTANCE_NAME_PATTERN,
	forwardsToHost,
	iapToInstance,
} from '../../shared/proxies';
import { AUTH_METHODS, AWS_PROFILE_PATTERN, AWS_REGION_PATTERN, AZURE_TENANT_PATTERN, GCP_INSTANCE_PATTERN, HOSTNAME_PATTERN, getCloudProvider, getPlatform, type CloudTarget } from '../../shared/platforms';
import { messages, type Locale } from '../../shared/i18n';
import { boardSchema } from './boardSchema';
import { queryBookEntrySchema } from './queryBookSchema';
import { QUERY_BOOK_MAX } from '../../shared/queryBook';
import { IDENT_MAX, IDENT_PARAM_TYPES, PARAM_TYPES } from '../../shared/sqlParams';
import { paramSpecsSchema } from './queryBookSchema';
import { DUMP_TOOLS } from '../../shared/backup';
import { CLI_TOOLS } from '../../shared/cliTools';
import { ESTIMATE_MODES, ROW_THRESHOLD_MAX } from '../../shared/writeSafety';

/**
 * On-disk formats. Bump a format version on every breaking change and add a migration
 * (migrations.ts for config.json).
 *
 * - config.json: app-level, unencrypted — only what is needed before anyone has unlocked
 *   (preferences, the list of accounts). Never put connection data or secrets in here.
 * - vaults/<accountId>.vault.json: everything of one account, encrypted (vaultStore.ts).
 */
export const CONFIG_VERSION = 1;
export const VAULT_VERSION = 1;

const id = z.string().min(1).max(100);
const base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

// ---- shared entities ----

export const categorySchema = z.object({
	id,
	name: z.string().trim().min(1).max(CATEGORY_NAME_MAX),
	color: z.enum(CATEGORY_COLORS),
}) satisfies z.ZodType<Category>;

export const environmentSchema = z.preprocess(
	// Briefly stored as one `level` (none / highlight / protect) before frame and question were separate.
	value => {
		if (!value || typeof value !== 'object' || !('level' in value)) return value;
		const { level, ...rest } = value as Record<string, unknown>;
		return { frame: level !== 'none', confirm: level === 'protect', ...rest };
	},
	z.object({
		id,
		name: z.string().trim().max(CATEGORY_NAME_MAX),
		short: z.string().trim().max(ENVIRONMENT_SHORT_MAX),
		color: z.enum(CATEGORY_COLORS),
		frame: z.boolean(),
		confirm: z.boolean(),
	}),
) satisfies z.ZodType<EnvironmentDef>;

/** One entry per cloud provider, told apart by `provider` (see shared/platforms/cloud.ts). */
const cloudTargetSchema = z.discriminatedUnion('provider', [
	z.object({
		provider: z.literal('gcp'),
		instanceConnectionName: z.string().regex(GCP_INSTANCE_PATTERN, 'expected project:region:instance'),
		ipType: z.enum(['PUBLIC', 'PRIVATE', 'PSC']),
		route: z.enum(['connector', 'dataapi']).optional(),
	}),
	z.object({
		provider: z.literal('aws'),
		host: z.string().regex(HOSTNAME_PATTERN, 'expected a host name'),
		port: z.number().int().min(1).max(65535),
		region: z.string().regex(AWS_REGION_PATTERN, 'expected an AWS region like eu-central-1'),
		profile: z.string().regex(AWS_PROFILE_PATTERN).optional(),
	}),
	z.object({
		provider: z.literal('azure'),
		host: z.string().regex(HOSTNAME_PATTERN, 'expected a host name'),
		port: z.number().int().min(1).max(65535),
		tenantId: z.string().regex(AZURE_TENANT_PATTERN, 'expected a tenant ID or domain').optional(),
	}),
]) satisfies z.ZodType<CloudTarget>;

/** Early builds stored Google targets as `cloudSql` without a provider; read them as `cloud`. */
/** Names kubectl accepts; never starting with `-`, so they can not turn into options. */
export const KUBE_CONTEXT_PATTERN = /^[\w.@][\w.@:/-]{0,252}$/;
export const KUBE_NAMESPACE_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const KUBE_TARGET_PATTERN = /^(service|deployment|statefulset|pod)\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** User names ssh accepts; never starting with `-`. */
export const SSH_USER_PATTERN = /^[\w.@][\w.@\\-]{0,99}$/;

const proxySchema = z.discriminatedUnion('kind', [
	z.object({
		kind: z.literal('kubectl'),
		context: z.string().regex(KUBE_CONTEXT_PATTERN).optional(),
		namespace: z.string().regex(KUBE_NAMESPACE_PATTERN).optional(),
		target: z.string().regex(KUBE_TARGET_PATTERN).optional(),
		selector: z.string().regex(KUBE_SELECTOR_PATTERN, 'expected a label selector like app=postgres').optional(),
		secret: z
			.object({
				name: z.string().regex(KUBE_SECRET_PATTERN, 'expected a Secret name'),
				passwordKey: z.string().regex(KUBE_SECRET_KEY_PATTERN, 'expected a key of the Secret'),
				userKey: z.string().regex(KUBE_SECRET_KEY_PATTERN, 'expected a key of the Secret').optional(),
			})
			.optional(),
		port: z.number().int().min(1).max(65535).optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
	z.object({
		kind: z.literal('ssm'),
		instanceId: z.string().regex(SSM_INSTANCE_ID_PATTERN, 'expected an instance ID like i-0123456789abcdef0').optional(),
		instanceName: z.string().regex(SSM_INSTANCE_NAME_PATTERN, 'expected the Name tag of an instance').optional(),
		region: z.string().regex(AWS_REGION_PATTERN, 'expected an AWS region like eu-central-1'),
		profile: z.string().regex(AWS_PROFILE_PATTERN).optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
	z.object({
		kind: z.literal('iap'),
		project: z.string().regex(GCP_PROJECT_PATTERN, 'expected a Google Cloud project ID'),
		zone: z.string().regex(GCP_ZONE_PATTERN, 'expected a zone like europe-west3-a').optional(),
		instance: z.string().regex(GCP_NAME_PATTERN, 'expected an instance name').optional(),
		region: z.string().regex(GCP_REGION_PATTERN, 'expected a region like europe-west3').optional(),
		network: z.string().regex(GCP_NAME_PATTERN, 'expected a network name').optional(),
		destGroup: z.string().regex(GCP_NAME_PATTERN, 'expected a destination group name').optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
	z.object({
		kind: z.literal('socks5'),
		host: z.string().trim().regex(HOSTNAME_PATTERN, 'expected a host name'),
		port: z.number().int().min(1).max(65535),
		user: z.string().min(1).max(255).optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
	z.object({
		kind: z.literal('http'),
		host: z.string().trim().regex(HOSTNAME_PATTERN, 'expected a host name'),
		port: z.number().int().min(1).max(65535),
		user: z.string().min(1).max(255).optional(),
		tls: z.boolean().optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
	z.object({
		kind: z.literal('ssh'),
		host: z.string().trim().regex(HOSTNAME_PATTERN, 'expected a host name'),
		port: z.number().int().min(1).max(65535),
		user: z.string().trim().regex(SSH_USER_PATTERN, 'expected a user name'),
		auth: z.enum(SSH_AUTH_KINDS),
		keyPath: z.string().trim().min(1).max(4096).optional(),
		localPort: z.number().int().min(1024).max(65535).optional(),
	}),
]);

const tlsSchema = z.object({
	mode: z.enum(TLS_MODES),
	caFile: z.string().trim().min(1).max(4096).optional(),
	certFile: z.string().trim().min(1).max(4096).optional(),
	keyFile: z.string().trim().min(1).max(4096).optional(),
});

function upgradeLegacyConnection(raw: unknown): unknown {
	if (!raw || typeof raw !== 'object') return raw;
	let c = raw as Record<string, unknown>;
	if ('cloudSql' in c) {
		const { cloudSql, ...rest } = c;
		c = cloudSql && typeof cloudSql === 'object' ? { ...rest, cloud: { provider: 'gcp', ...cloudSql } } : rest;
	}
	// The Kubernetes route of Cloud SQL became the connection's proxy.
	const cloud = c.cloud as Record<string, unknown> | undefined;
	if (cloud?.provider === 'gcp' && (cloud.route === 'kubernetes' || 'kubeProxy' in cloud)) {
		const { route, kubeProxy, ...target } = cloud;
		const [context, namespace, deployment] = typeof kubeProxy === 'string' ? kubeProxy.split('/') : [];
		c = { ...c, cloud: target };
		if (route === 'kubernetes') c.proxy = { kind: 'kubectl', ...(context && namespace && deployment ? { context, namespace, target: `deployment/${deployment}` } : {}) };
	}
	return c;
}

const connectionObject = z
	.object({
		id,
		name: z.string().trim().min(1).max(100),
		engine: z.enum(DB_ENGINES),
		categoryId: id.nullable(),
		favorite: z.boolean(),
		auth: z.enum(AUTH_METHODS),
		database: z.string().max(200),
		user: z.string().max(200),
		host: z.string().trim().max(255).optional(),
		port: z.number().int().min(1).max(65535).optional(),
		cloud: cloudTargetSchema.optional(),
		proxy: proxySchema.optional(),
		tls: tlsSchema.optional(),
		filePath: z.string().max(4096).optional(),
		params: z.record(z.string().max(100), z.string().max(1000)).optional(),
		environment: id.optional(),
		readOnly: z.boolean().optional(),
	})
	// What a connection needs depends on its platform (see shared/platforms); checked here so main never stores a half-filled one.
	.superRefine((c, ctx) => {
		const need = (ok: boolean, path: string, message: string): void => {
			if (!ok) ctx.addIssue({ code: 'custom', path: [path], message });
		};
		const platform = getPlatform(c.engine);
		if (platform.kind === 'file') {
			need(!!c.filePath, 'filePath', `${platform.label} needs a file`);
			need(c.auth === 'none', 'auth', `${platform.label} has no login`);
		} else if (c.cloud) {
			need(platform.cloudProviders.includes(c.cloud.provider), 'cloud', `${platform.label} cannot be reached through ${c.cloud.provider}`);
			need(getCloudProvider(c.cloud.provider).authMethods.includes(c.auth), 'auth', `${c.auth} is not available for ${c.cloud.provider}`);
		} else {
			need(platform.authMethods.includes(c.auth), 'auth', `${c.auth} is not available for ${platform.label}`);
			need(!!c.host || !!c.proxy, 'host', 'Host missing');
		}
		if (c.proxy && forwardsToHost(c.proxy)) {
			// SSH, SSM, IAP, SOCKS5 and HTTP forward one local port to the connection's host and port.
			need(platform.kind === 'server' && !sshUnsupported(c.engine), 'proxy', `${platform.label} can not be reached through a tunnel to one host`);
			need(!c.cloud, 'proxy', 'This tunnel is only used for host connections');
			if (iapToInstance(c.proxy)) need(!!c.port, 'port', 'IAP needs the port of the database on the instance');
			else need(!!c.host && !!c.port, 'host', 'The tunnel needs the database host and port as seen from the other end');
			if (c.proxy.kind === 'ssh') need(c.proxy.auth !== 'key' || !!c.proxy.keyPath, 'proxy', 'The SSH tunnel needs a key file');
			if (c.proxy.kind === 'ssm') need(!!c.proxy.instanceId !== !!c.proxy.instanceName, 'proxy', 'SSM needs either an instance ID or an instance name');
			if (c.proxy.kind === 'iap') {
				const { zone, instance, region, network, destGroup } = c.proxy;
				const toInstance = !!(zone && instance) && !region && !network && !destGroup;
				const toHost = !!(region && network) && !zone && !instance;
				need(toInstance || toHost, 'proxy', 'IAP needs zone and instance, or region and network');
			}
		} else if (c.proxy?.kind === 'kubectl') {
			need(platform.kind === 'server', 'proxy', `${platform.label} is not reached over the network`);
			if (c.cloud) need(c.cloud.provider === 'gcp' && c.cloud.route !== 'dataapi', 'proxy', 'A proxy is only used for Cloud SQL through the connector route');
			// Without Cloud SQL there is nothing to find the target by.
			else need(!!(c.proxy.context && c.proxy.namespace && (c.proxy.target || c.proxy.selector) && c.proxy.port), 'proxy', 'The proxy needs context, namespace, target and port');
			if (c.proxy.target || c.proxy.selector || c.proxy.secret) need(!!(c.proxy.context && c.proxy.namespace), 'proxy', 'The proxy target needs a context and a namespace');
			need(!(c.proxy.target && c.proxy.selector), 'proxy', 'The proxy takes a target or a label selector, not both');
			// Cloud SQL through its proxy logs in with IAM; a Secret has nothing to replace there.
			need(!(c.cloud && (c.proxy.selector || c.proxy.secret)), 'proxy', 'Label selectors and Secrets are only used for host connections');
		}
		if (c.tls) {
			const support = tlsSupport(c.engine);
			if (!isTlsSupported(support)) need(false, 'tls', `${platform.label} has no SSL/TLS settings`);
			else {
				need(support.modes.includes(c.tls.mode), 'tls', `${platform.label} can not do SSL mode ${c.tls.mode}`);
				need(support.ca || !c.tls.caFile, 'tls', `${platform.label} takes no CA file`);
				need(support.clientCert || !(c.tls.certFile || c.tls.keyFile), 'tls', `${platform.label} takes no client certificate`);
			}
		}
	}) satisfies z.ZodType<Connection>;

export const connectionSchema = z.preprocess(upgradeLegacyConnection, connectionObject);

// ---- config.json ----

export const preferencesSchema = z.object({
	locale: z.enum(Object.keys(messages) as [Locale, ...Locale[]]),
	theme: z.enum(THEMES).default('system'),
	autoLockMinutes: z
		.number()
		.refine((n): n is AutoLockMinutes => (AUTO_LOCK_MINUTES as readonly number[]).includes(n))
		.default(15),
	lockOnSleep: z.boolean().default(true),
	toolPaths: z.partialRecord(z.enum([...DUMP_TOOLS, ...CLI_TOOLS]), z.string().max(1024)).optional(),
	// A damaged value falls back to the defaults instead of resetting every preference.
	writeSafety: z
		.object({ confirmUnfiltered: z.boolean(), estimate: z.enum(ESTIMATE_MODES), rowThreshold: z.number().int().min(1).max(ROW_THRESHOLD_MAX), protectedTransactions: z.boolean() })
		.optional()
		.catch(undefined),
}) satisfies z.ZodType<Preferences>;

/**
 * The preferences that belong to an account (kept in its vault): how the console guards writes and when
 * the vault locks by itself. Missing ones fall back to config.json's, where they lived before.
 */
export const ACCOUNT_PREFERENCE_KEYS = ['writeSafety', 'autoLockMinutes', 'lockOnSleep'] as const;
export const accountPreferencesSchema = preferencesSchema.pick({ writeSafety: true, autoLockMinutes: true, lockOnSleep: true }).partial();

const accountBase = { id: z.uuid(), name: z.string().trim().min(1).max(100), createdAt: z.iso.datetime() };

export const accountSchema = z.discriminatedUnion('kind', [
	z.object({ ...accountBase, kind: z.literal('local') }),
	z.object({ ...accountBase, kind: z.literal('remote'), serverUrl: z.url({ protocol: /^https$/ }), email: z.email() }),
]) satisfies z.ZodType<Account>;

export const configSchema = z.object({
	formatVersion: z.literal(CONFIG_VERSION),
	preferences: preferencesSchema,
	accounts: z.array(accountSchema).refine(accounts => new Set(accounts.map(a => a.id)).size === accounts.length, 'account ids must be unique'),
	lastAccountId: z.uuid().nullable(),
});

export type ConfigFile = z.infer<typeof configSchema>;

// ---- vaults/<accountId>.vault.json ----

/** AES-256-GCM output, all parts base64. */
export const sealedSchema = z.object({ iv: base64, tag: base64, ciphertext: base64 });

/** Bounds keep a tampered file from making us burn gigabytes of RAM in scrypt. */
export const kdfSchema = z
	.object({
		name: z.literal('scrypt'),
		N: z
			.number()
			.int()
			.min(2 ** 14)
			.max(2 ** 20)
			.refine(n => (n & (n - 1)) === 0, 'N must be a power of two'),
		r: z.number().int().min(8).max(16),
		p: z.number().int().min(1).max(4),
		salt: base64,
	})
	.refine(kdf => 128 * kdf.N * kdf.r * kdf.p <= 1024 ** 3, 'scrypt parameters need more than 1 GiB');

export const vaultFileSchema = z.object({
	formatVersion: z.literal(VAULT_VERSION),
	kdf: kdfSchema,
	/** The random vault key, encrypted with the key derived from the master password. */
	keyWrap: sealedSchema,
	/** VaultData as JSON, encrypted with the vault key. */
	data: sealedSchema,
});

/** The decrypted content of a vault. */
const objectGroupSchema = z.object({ kind: z.enum(OBJECT_KINDS), items: z.array(z.object({ name: z.string().max(500), detail: z.string().max(2000).optional() })) });

const schemaInfoSchema = z.object({
	name: z.string().max(500),
	groups: z.array(objectGroupSchema).optional(),
	tables: z.array(z.object({ name: z.string().max(500), kind: z.enum(['table', 'view']), rowEstimate: z.number(), sizeBytes: z.number() })),
});

export const virtualViewSchema = z.object({
	id,
	connectionId: id,
	name: z.string().trim().min(1).max(100),
	sql: z.string().trim().min(1).max(100_000),
});

/** A remembered parameter value; names (schema, table, column) carry where they are. */
const paramValueSchema = z.object({
	type: z.enum([...PARAM_TYPES, ...IDENT_PARAM_TYPES]),
	value: z.string().max(10_000),
	schema: z.string().max(IDENT_MAX).optional(),
	table: z.string().max(IDENT_MAX).optional(),
	qualified: z.boolean().optional(),
});

export const queryConsoleSchema = z.object({
	id,
	connectionId: id,
	name: z.string().trim().min(1).max(100),
	sql: z.string().max(1_000_000),
	schema: z.string().min(1).max(200).optional(),
	/** Typed parameters copied from the snippet it was opened from. */
	params: paramSpecsSchema.optional(),
	updatedAt: z.string().max(40),
});

/** A console's pinned result kept with it (see shared/pinnedResults); size capped in queries/ipc.ts. */
export const pinnedResultSchema = z.object({
	consoleId: id,
	sql: z.string().max(100_000),
	params: z.record(z.string().max(130), paramValueSchema).optional(),
	at: z.string().max(40),
	columns: z.array(z.string().max(1000)).max(2000),
	rows: z.array(z.array(z.string().nullable())).max(1000),
	truncated: z.boolean().optional(),
	matchColumns: z.array(z.string().max(1000)).max(64).optional(),
	matchPosition: z.boolean().optional(),
});

export const queryFileSchema = z.object({
	id,
	connectionId: id,
	path: z.string().min(1).max(4096),
	name: z.string().max(500),
});

export const historyEntrySchema = z.object({
	id,
	connectionId: id,
	sql: z.string().min(1).max(20_000),
	at: z.string().max(40),
	durationMs: z.number().int().min(0).max(86_400_000),
	rows: z.number().int().min(0).optional(),
	failed: z.boolean().optional(),
});

export const vaultDataSchema = z.object({
	categories: z.array(categorySchema),
	/** Vaults from before environments were editable get the defaults. */
	environments: z.array(environmentSchema).default(() => DEFAULT_ENVIRONMENTS.map(e => ({ ...e }))),
	connections: z.array(connectionSchema),
	/** Passwords, tokens, … — key naming see vaultStore.secretKeys. */
	secrets: z.record(z.string(), z.string()),
	/** Schemas a connection showed when it was last connected, so the explorer can list them offline. */
	schemaCache: z.record(z.string(), z.array(schemaInfoSchema)).default({}),
	virtualViews: z.array(virtualViewSchema).default([]),
	/** Boards ("Views" in the UI): charts and numbers from read-only queries, see boardSchema.ts. */
	boards: z.array(boardSchema).default([]),
	consoles: z.array(queryConsoleSchema).default([]),
	/** The Query Book: saved queries and snippets of this account, for every connection (see queryBookSchema.ts). */
	queryBook: z.array(queryBookEntrySchema).max(QUERY_BOOK_MAX).optional(),
	/** Results pinned in consoles that the user chose to keep with them. */
	pinnedResults: z.array(pinnedResultSchema).max(10).optional(),
	/** The last `:name` parameter values per console or .sql file (they may hold data, so only here in the vault). */
	consoleParams: z.record(z.string().max(100), z.record(z.string().max(130), paramValueSchema)).optional(),
	/** .sql files opened in tystie; their content stays on disk. */
	queryFiles: z.array(queryFileSchema).default([]),
	/** Tabs open in the main panel. */
	openTabs: z
		.array(
			z.object({
				kind: z.enum(['table', 'virtual', 'console', 'file', 'diagram', 'compare', 'board', 'object', 'design', 'querybook']),
				connectionId: id,
				id: z.string().max(700).optional(),
				schema: z.string().max(500).optional(),
				table: z.string().max(500).optional(),
			}),
		)
		.max(100)
		.default([]),
	/** Table positions per `connectionId|schema`, as arranged in the diagram. */
	diagramLayouts: z.record(z.string().max(1000), z.record(z.string().max(500), z.object({ x: z.number().finite(), y: z.number().finite() }))).default({}),
	/** Statements run in consoles, newest last; capped in queries/ipc.ts. */
	queryHistory: z.array(historyEntrySchema).default([]),
	/** Copilot provider and models (the API keys are in `secrets`, see copilot/ipc.ts). */
	copilot: z
		.object({
			provider: z.enum(COPILOT_PROVIDERS).nullable(),
			models: z.record(z.string().max(40), z.string().max(COPILOT_MODEL_MAX)),
			baseUrl: z.string().max(COPILOT_URL_MAX),
			noticeAccepted: z.boolean(),
		})
		.optional(),
	/**
	 * Copilot conversations, newest first. Entries are checked one by one in normalizeCopilotChats, so a
	 * damaged conversation is dropped instead of keeping the vault from opening.
	 */
	copilotChats: z.array(z.unknown()).optional().catch(undefined),
	/** Last tabs per connection, brought back when it connects again; checked tab by tab in normalizeRecentTabs (workspaceSchema.ts). */
	recentTabs: z.record(z.string().max(100), z.array(z.unknown())).optional().catch(undefined),
	/** Named workspaces (saved sets of tabs); checked one by one in normalizeWorkspaces (workspaceSchema.ts). */
	workspaces: z.array(z.unknown()).optional().catch(undefined),
	/** This account's preferences (see ACCOUNT_PREFERENCE_KEYS); a damaged value falls back to the device's. */
	preferences: z
		.lazy(() => accountPreferencesSchema)
		.optional()
		.catch(undefined),
});

const chatText = (max: number) => z.string().max(max).optional();
const copilotChatSchema = z.object({
	id: z.string().regex(/^[\w-]{1,64}$/),
	title: z.string().max(200),
	createdAt: z.string().max(40),
	updatedAt: z.string().max(40),
	context: z.object({ connectionId: chatText(100), connectionName: chatText(200), engine: chatText(40), tab: chatText(20), schema: chatText(500), table: chatText(500), object: chatText(200) }),
	/** Shapes are the app's own (shared/copilot, copilot/providers); written only by main. */
	messages: z.array(z.object({ id: z.number(), role: z.enum(['user', 'assistant']), text: z.string(), parts: z.array(z.unknown()) }).loose()),
	history: z.array(z.object({ role: z.enum(['user', 'assistant', 'tool']) }).loose()),
});

/** Valid conversations only, newest first, at most COPILOT_CHATS_MAX. */
export function normalizeCopilotChats(list: unknown[]): unknown[] {
	const valid = list.flatMap(item => {
		const parsed = copilotChatSchema.safeParse(item);
		return parsed.success ? [item as z.infer<typeof copilotChatSchema>] : [];
	});
	const unique = valid.filter((c, i) => valid.findIndex(o => o.id === c.id) === i);
	return unique.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, COPILOT_CHATS_MAX);
}

export type KdfParams = z.infer<typeof kdfSchema>;
export type Sealed = z.infer<typeof sealedSchema>;
export type VaultFile = z.infer<typeof vaultFileSchema>;
export type VaultData = z.infer<typeof vaultDataSchema>;
