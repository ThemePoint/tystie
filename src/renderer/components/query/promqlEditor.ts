import { PromQLExtension, type PrometheusClient } from '@prometheus-io/codemirror-promql';
import type { Extension } from '@codemirror/state';

/**
 * PromQL in the editor: highlighting and completion from @prometheus-io/codemirror-promql. Its
 * completion asks the server for metric names, labels, label values and metadata through
 * connections.timeseries (`api`), so auth headers and TLS stay in main. The linter is off: a console
 * holds several expressions, separated by blank lines, which the parser would call an error.
 */

/** Label names and values are looked up over the last 12 hours. */
const LOOKBACK_S = 12 * 3600;

function client(connectionId: () => string | undefined): PrometheusClient {
	const span = (): { start: string; end: string } => {
		const end = Math.floor(Date.now() / 1000);
		return { start: String(end - LOOKBACK_S), end: String(end) };
	};
	// Answers are kept for a minute: completion asks again on every key.
	const cache = new Map<string, { at: number; data: Promise<unknown> }>();
	const api = (path: string, params: Record<string, string | string[]> = {}): Promise<unknown> => {
		const id = connectionId();
		if (!id) return Promise.resolve(null);
		// The time span moves with every call: it is no part of the key.
		const key = `${id}\u0000${path}\u0000${JSON.stringify(Object.entries(params).filter(([k]) => k !== 'start' && k !== 'end'))}`;
		const hit = cache.get(key);
		if (hit && Date.now() - hit.at < 60_000) return hit.data;
		const data = window.api.connections
			.timeseries(id, { op: 'api', path, params })
			.then(reply => (reply.op === 'api' ? reply.data : null))
			// Not connected, or the server leaves the endpoint out: nothing to complete.
			.catch(() => null);
		if (cache.size > 200) cache.clear();
		cache.set(key, { at: Date.now(), data });
		return data;
	};
	const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
	return {
		labelNames: async metric => strings(await api('labels', { ...span(), ...(metric ? { 'match[]': metric } : {}) })),
		labelValues: async (label, metric) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(label) ? strings(await api(`label/${label}/values`, { ...span(), ...(metric ? { 'match[]': metric } : {}) })) : []),
		metricMetadata: async () => {
			const data = await api('metadata');
			return data && typeof data === 'object' ? (data as Record<string, { type: string; help: string }[]>) : {};
		},
		series: async metric => {
			const data = await api('series', { ...span(), 'match[]': metric });
			return Array.isArray(data) ? data.map(s => new Map(Object.entries(s && typeof s === 'object' ? (s as Record<string, string>) : {}))) : [];
		},
		metricNames: async () => strings(await api('label/__name__/values', span())),
		flags: async () => ({}),
	};
}

export function promqlLanguage(connectionId: () => string | undefined): Extension {
	return new PromQLExtension()
		.activateLinter(false)
		.setComplete({ remote: client(connectionId), maxMetricsMetadata: 10_000 })
		.asExtension();
}
