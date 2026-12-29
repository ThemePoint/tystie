import { getPlatform, isServerPlatform, PLATFORMS, platformForScheme, type PlatformDefinition, type ServerPlatform, type ServerPlatformId } from './platforms';

/**
 * Connection strings ⇄ form fields. Schemes and styles come from each platform's `url` definition
 * (shared/platforms), always also accepted with a `jdbc:` prefix:
 *   uri:        scheme://user:pass@host:5432/db?sslmode=require
 *   semicolon:  scheme://host:1433;databaseName=db;user=sa;password=…;encrypt=true
 *               (a semicolon platform also accepts the uri style when pasted)
 */

export interface UrlFields {
	engine: ServerPlatformId;
	host: string;
	port: string;
	database: string;
	user: string;
	password: string;
	/** Everything else from the query string / JDBC properties, e.g. `sslmode`. */
	params: Record<string, string>;
}

const decode = (value: string): string => {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
};

/** `host:port`, `[::1]:5432` or `host\instance:1433` → host + port. */
function splitHostPort(value: string): { host: string; port: string } {
	const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(value);
	if (ipv6) return { host: ipv6[1], port: ipv6[2] ?? '' };
	const at = value.lastIndexOf(':');
	return at > 0 && /^\d+$/.test(value.slice(at + 1)) ? { host: value.slice(0, at), port: value.slice(at + 1) } : { host: value, port: '' };
}

function parseSemicolon(engine: ServerPlatformId, rest: string): UrlFields | null {
	const [hostPart, ...props] = rest.split(';');
	if (!hostPart) return null;
	const fields: UrlFields = { engine, ...splitHostPort(hostPart), database: '', user: '', password: '', params: {} };
	for (const prop of props) {
		const eq = prop.indexOf('=');
		if (eq <= 0) continue;
		const key = prop.slice(0, eq).trim();
		const value = prop.slice(eq + 1).trim();
		const lower = key.toLowerCase();
		if (lower === 'databasename' || lower === 'database') fields.database = value;
		else if (lower === 'user' || lower === 'username') fields.user = value;
		else if (lower === 'password') fields.password = value;
		else fields.params[key] = value;
	}
	return fields.host ? fields : null;
}

/** A hosted variant (Neon, PlanetScale, …) recognised by its host name in a URL of its base platform. */
function hostedVariant(engine: ServerPlatformId, host: string): ServerPlatformId {
	const lower = host.toLowerCase();
	const found = (PLATFORMS as readonly PlatformDefinition[]).find(p => isServerPlatform(p) && (p.id === engine || p.variantOf === engine) && p.url.hosts?.some(h => lower.endsWith(h)));
	return (found?.id as ServerPlatformId | undefined) ?? engine;
}

/** `null` if the text is not a connection string we understand. */
export function parseConnectionUrl(text: string): UrlFields | null {
	const value = text.trim().replace(/^jdbc:/i, '');
	const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value);
	const platform = scheme ? platformForScheme(scheme[1]) : undefined;
	if (!scheme || !platform) return null;
	const engine = platform.id;

	const rest = value.slice(scheme[0].length);
	if (platform.url.style === 'semicolon' && rest.includes(';')) return parseSemicolon(engine, rest);

	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (!url.hostname) return null;
	const host = url.hostname.replace(/^\[|\]$/g, '');
	const { authToken, ...params } = Object.fromEntries(url.searchParams);
	const lowerScheme = scheme[1].toLowerCase();
	return {
		engine: hostedVariant(engine, host),
		host,
		port: url.port,
		database: decode(url.pathname.replace(/^\//, '')),
		user: decode(url.username),
		// libSQL / Turso: `libsql://db-org.turso.io?authToken=…`, the token is the password.
		password: decode(url.password) || (engine === 'libsql' && authToken ? authToken : ''),
		params: {
			...params,
			...(authToken !== undefined && engine !== 'libsql' ? { authToken } : {}),
			...(lowerScheme === 'mongodb+srv' ? { srv: 'true' } : {}),
			...(lowerScheme === 'rediss' || lowerScheme === 'valkeys' ? { tls: 'true' } : {}),
			// Bolt: `bolt://` talks to one server, `+s` checks the certificate, `+ssc` only encrypts.
			...(/^bolt(\+|$)/.test(lowerScheme) ? { protocol: 'bolt' } : {}),
			...(/^(neo4j|bolt)\+s$/.test(lowerScheme) ? { tls: 'true' } : /^(neo4j|bolt)\+ssc$/.test(lowerScheme) ? { tls: 'insecure' } : {}),
		},
	};
}

/** Builds the URL shown in the form. The password is never included. */
export function buildConnectionUrl(fields: Omit<UrlFields, 'password'>): string {
	if (!fields.host) return '';
	const { url } = getPlatform(fields.engine) as ServerPlatform;
	const scheme = url.schemes[0];
	const host = fields.host.includes(':') ? `[${fields.host}]` : fields.host;
	const hostPort = fields.port ? `${host}:${fields.port}` : host;

	if (url.style === 'semicolon') {
		const props = [fields.database && `databaseName=${fields.database}`, fields.user && `user=${fields.user}`, ...Object.entries(fields.params).map(([k, v]) => `${k}=${v}`)].filter(Boolean);
		return `${scheme}://${[hostPort, ...props].join(';')}`;
	}

	const user = fields.user ? `${encodeURIComponent(fields.user)}@` : '';
	// mongodb+srv: DNS names the hosts and ports.
	const { srv, ...params } = fields.params;
	if (fields.engine === 'mongodb' && srv === 'true') {
		const rest = new URLSearchParams(params).toString();
		return `mongodb+srv://${user}${host}/${encodeURIComponent(fields.database)}${rest ? `?${rest}` : ''}`;
	}
	const query = new URLSearchParams(fields.params).toString();
	return `${scheme}://${user}${hostPort}/${encodeURIComponent(fields.database)}${query ? `?${query}` : ''}`;
}
