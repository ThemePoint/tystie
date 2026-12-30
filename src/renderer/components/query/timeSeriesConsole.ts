import { reactive, ref, watch, type Ref } from 'vue';
import type { QueryResult } from '../../../shared/ipc';
import { dialectOf, type PlatformId } from '../../../shared/platforms';
import { DEFAULT_RANGE, cleanRange, looksLikeFlux, looksLikeLineProtocol, type TimeRange, type TimeSeriesInfo, type TsLanguage } from '../../../shared/timeseries';

/**
 * The InfluxDB and Prometheus console's settings beside its text: the language, the bucket or
 * database and the time range. Kept per console in localStorage (no secrets in there), so a
 * console opens again as it was left. Queries go through connections.timeseries.
 */

export interface TsSettings {
	/** Unset: what the text reads like (see guessLanguage). */
	language?: TsLanguage;
	range: TimeRange;
	/** InfluxDB: bucket (v2) or database (v3); unset: the connection's. */
	database?: string;
}

const KEY = 'tystie.tsConsole.';
const all = reactive(new Map<string, TsSettings>());

function load(id: string): TsSettings {
	try {
		const raw = JSON.parse(localStorage.getItem(KEY + id) ?? 'null') as Partial<TsSettings> | null;
		if (raw && typeof raw === 'object') return { range: cleanRange(raw.range), ...(typeof raw.language === 'string' ? { language: raw.language } : {}), ...(typeof raw.database === 'string' && raw.database ? { database: raw.database } : {}) };
	} catch {
		// A broken entry starts over.
	}
	return { range: { ...DEFAULT_RANGE } };
}

/** The settings of a console (or file); changes are saved as they happen. */
export function tsSettings(id: string): TsSettings {
	let s = all.get(id);
	if (!s) {
		all.set(id, load(id));
		s = all.get(id)!;
	}
	return s;
}

export function saveTsSettings(id: string, next: TsSettings): void {
	const clean: TsSettings = { range: cleanRange(next.range), ...(next.language ? { language: next.language } : {}), ...(next.database ? { database: next.database } : {}) };
	all.set(id, clean);
	try {
		localStorage.setItem(KEY + id, JSON.stringify(clean));
	} catch {
		// Storage full or off: kept for this window only.
	}
}

/** The language a statement runs in: the picked one, else what it reads like, else the server's first. */
export function guessLanguage(engine: PlatformId, text: string, picked: TsLanguage | undefined, info: TimeSeriesInfo | null): TsLanguage {
	if (dialectOf(engine) === 'prometheus') return 'promql';
	if (dialectOf(engine) === 'loki') return 'logql';
	const offered = info?.languages ?? ['influxql'];
	if (picked && offered.includes(picked)) return picked;
	if (looksLikeFlux(text) && offered.includes('flux')) return 'flux';
	if (looksLikeLineProtocol(text)) return 'lineProtocol';
	return offered.find(l => l !== 'lineProtocol') ?? 'influxql';
}

const cleanError = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Runs one statement of the console with its settings. */
export async function runTimeSeries(connectionId: string, engine: PlatformId, text: string, settings: TsSettings, info: TimeSeriesInfo | null, maxRows?: number): Promise<QueryResult> {
	const language = guessLanguage(engine, text, settings.language, info);
	try {
		const reply = await window.api.connections.timeseries(connectionId, {
			op: 'query',
			text,
			language,
			range: JSON.parse(JSON.stringify(settings.range)) as TimeRange,
			...(settings.database ? { database: settings.database } : {}),
			...(maxRows ? { maxRows } : {}),
		});
		if (reply.op !== 'query') throw new Error('Unexpected answer');
		return reply.result;
	} catch (err) {
		throw new Error(cleanError(err));
	}
}

/** What the server speaks (languages, buckets), asked once per connected session. */
const infos = new Map<string, Promise<TimeSeriesInfo | null>>();

export function useTimeSeriesInfo(connectionId: () => string, live: () => boolean): Ref<TimeSeriesInfo | null> {
	const info = ref<TimeSeriesInfo | null>(null);
	watch(
		() => [connectionId(), live()] as const,
		async ([id, isLive]) => {
			if (!isLive) {
				infos.delete(id);
				return;
			}
			let pending = infos.get(id);
			if (!pending) {
				pending = window.api.connections
					.timeseries(id, { op: 'info' })
					.then(r => (r.op === 'info' ? r : null))
					.catch(() => null);
				infos.set(id, pending);
			}
			const found = await pending;
			if (id === connectionId()) info.value = found;
		},
		{ immediate: true },
	);
	return info;
}
