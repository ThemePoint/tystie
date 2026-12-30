import http from 'node:http';
import https from 'node:https';
import type { Connection } from '../../shared/ipc';
import { nodeTls, tlsOf } from './tls';
import type { Endpoint } from './types';

/**
 * A small JSON-over-HTTP client for the time-series drivers (InfluxDB, Prometheus): base URL with an
 * optional path prefix, a keep-alive agent with the connection's TLS settings, auth headers and
 * requests the console can stop. Headers are never logged (they hold the token).
 */

export interface HttpReply {
	status: number;
	text: string;
	json: unknown;
	headers: http.IncomingHttpHeaders;
}

export interface HttpOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD';
	query?: Record<string, string | string[] | undefined>;
	body?: string | Buffer;
	contentType?: string;
	accept?: string;
	/** A console request: stopped by cancel(). */
	console?: boolean;
	timeoutMs?: number;
	headers?: Record<string, string>;
}

/** HTTPS unless the settings say otherwise: on for port 443 and the known clouds, else plain HTTP. */
export function wantsTls(endpoint: Endpoint, host: string, port: number, clouds: RegExp): boolean {
	const own = tlsOf(endpoint);
	if (own) return own.mode !== 'disable';
	return port === 443 || clouds.test(host);
}

/** `Name: value` pairs, one per line or separated by `;`. Hop-by-hop and auth headers stay ours. */
export function parseHeaders(text: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const part of (text ?? '').split(/[;\n]/)) {
		const at = part.indexOf(':');
		if (at <= 0) continue;
		const name = part.slice(0, at).trim().toLowerCase();
		const value = part.slice(at + 1).trim();
		if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || ['host', 'content-length', 'connection', 'transfer-encoding'].includes(name)) continue;
		out[name] = value;
	}
	return out;
}

export class HttpApi {
	readonly base: URL;
	private readonly agent: http.Agent;
	private readonly running: Set<http.ClientRequest> = new Set();
	private readonly headers: () => Record<string, string>;

	constructor(connection: Connection, endpoint: Endpoint, options: { defaultPort: number; prefix?: string; clouds: RegExp; headers: () => Record<string, string> }) {
		const host = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
		const port = endpoint.port ?? connection.port ?? options.defaultPort;
		const tls = wantsTls(endpoint, host, port, options.clouds);
		const prefix = (options.prefix ?? '').trim().replace(/^\/*/, '/').replace(/\/+$/, '');
		this.base = new URL(`${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}${prefix === '/' ? '' : prefix}/`);
		const own = tlsOf(endpoint);
		this.agent = tls ? new https.Agent({ keepAlive: true, timeout: 60_000, ...(own ? nodeTls(own, endpoint.servername) : {}) }) : new http.Agent({ keepAlive: true, timeout: 60_000 });
		this.headers = options.headers;
	}

	url(path: string, query?: HttpOptions['query']): URL {
		const url = new URL(path.replace(/^\/+/, ''), this.base);
		for (const [k, v] of Object.entries(query ?? {})) {
			if (v === undefined) continue;
			for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, one);
		}
		return url;
	}

	request(path: string, options: HttpOptions = {}, retried: boolean = false): Promise<HttpReply> {
		const url = this.url(path, options.query);
		const data = options.body === undefined ? undefined : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
		const headers: Record<string, string> = {
			accept: options.accept ?? 'application/json',
			...(data ? { 'content-type': options.contentType ?? 'application/json', 'content-length': String(data.length) } : {}),
			...(options.headers ?? {}),
			...this.headers(),
		};
		const lib = url.protocol === 'https:' ? https : http;
		return new Promise<HttpReply>((resolve, reject) => {
			const req = lib.request(url, { method: options.method ?? (data ? 'POST' : 'GET'), agent: this.agent, timeout: options.timeoutMs ?? (options.console ? 300_000 : 30_000), headers }, res => {
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer) => chunks.push(c));
				res.on('end', () => {
					this.running.delete(req);
					const text = Buffer.concat(chunks).toString('utf8');
					let json: unknown;
					try {
						json = text && /json/i.test(String(res.headers['content-type'] ?? '')) ? JSON.parse(text) : undefined;
					} catch {
						json = undefined;
					}
					resolve({ status: res.statusCode ?? 0, text, json, headers: res.headers });
				});
				res.on('error', err => {
					this.running.delete(req);
					reject(err);
				});
			});
			if (options.console) this.running.add(req);
			req.on('timeout', () => req.destroy(new Error('The server did not answer in time')));
			req.on('error', (err: NodeJS.ErrnoException) => {
				this.running.delete(req);
				// A kept-alive socket the server closed while idle: the request never reached it, so it goes once more.
				if (req.reusedSocket && err.code === 'ECONNRESET' && !retried) return resolve(this.request(path, options, true));
				reject(friendlyHttpError(err, url.protocol === 'https:'));
			});
			req.end(data);
		});
	}

	/** Stops the console's requests. */
	cancel(): void {
		for (const req of this.running) req.destroy(new Error('Stopped'));
		this.running.clear();
	}

	close(): void {
		this.cancel();
		this.agent.destroy();
	}
}

export function friendlyHttpError(err: NodeJS.ErrnoException, tls: boolean): Error {
	const code = err.code ?? '';
	if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_UNTRUSTED/.test(code)) return new Error("The server's TLS certificate is not trusted (self-signed?). Choose its CA file in the SSL/TLS tab, or the mode require to skip the check.");
	if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return new Error(`The TLS certificate is for another host name (${err.message}). Use the mode verify-ca in the SSL/TLS tab to check only the CA.`);
	if (tls && /wrong version number|EPROTO|packet length too long/i.test(`${code} ${err.message}`)) return new Error('The server speaks plain HTTP on this port. Choose the mode disable in the SSL/TLS tab.');
	if (!tls && (code === 'ECONNRESET' || /socket hang up/i.test(err.message))) return new Error('The server closed the connection. It may expect HTTPS, so choose an SSL/TLS mode in the SSL/TLS tab.');
	if (code === 'ECONNREFUSED') return new Error(`Nothing answers on ${err.message.replace(/^.*ECONNREFUSED\s*/, '')}. Check host and port.`);
	return err;
}
