import { createHash, createHmac } from 'node:crypto';

/**
 * AWS Signature Version 4 for plain HTTP requests (Amazon OpenSearch Service `es`, OpenSearch
 * Serverless `aoss`): the headers to add. Small enough to keep here instead of pulling in a signer.
 */

export interface AwsCredentials {
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken?: string;
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest();
/** RFC 3986 encoding (encodeURIComponent leaves !'()* as they are). */
const rfc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signV4(request: { method: string; url: URL; headers: Record<string, string>; body?: Buffer }, region: string, service: string, credentials: AwsCredentials, now: Date = new Date()): Record<string, string> {
	const amzDate = now
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}/, '');
	const date = amzDate.slice(0, 8);
	const payloadHash = sha256(request.body ?? '');
	const headers: Record<string, string> = {
		...Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v])),
		host: request.url.host,
		'x-amz-date': amzDate,
		'x-amz-content-sha256': payloadHash,
		...(credentials.sessionToken ? { 'x-amz-security-token': credentials.sessionToken } : {}),
	};
	const signed = Object.keys(headers).sort();
	// Services other than S3 expect each path segment encoded once more than it is sent.
	const path = request.url.pathname
		.split('/')
		.map(segment => rfc3986(segment))
		.join('/');
	const query = [...request.url.searchParams.entries()]
		.map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
		.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
		.map(([k, v]) => `${k}=${v}`)
		.join('&');
	const canonical = [request.method.toUpperCase(), path || '/', query, ...signed.map(k => `${k}:${String(headers[k]).trim().replace(/\s+/g, ' ')}`), '', signed.join(';'), payloadHash].join('\n');
	const scope = `${date}/${region}/${service}/aws4_request`;
	const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
	const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region), service), 'aws4_request');
	const signature = createHmac('sha256', key).update(toSign).digest('hex');
	// Node sets the host header itself.
	const rest = Object.fromEntries(Object.entries(headers).filter(([k]) => k !== 'host'));
	return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` };
}
