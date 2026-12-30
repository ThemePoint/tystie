import type { Component } from 'vue';
import { Activity, Gauge, LayoutGrid, Logs } from 'lucide-vue-next';
import { getPlatform, isKvStore, type PlatformId } from '../../../shared/platforms';
import { hasPerformance } from '../../../shared/performance';
import type { ConnectionSection } from '../../composables/useView';

export interface SectionDef {
	id: ConnectionSection;
	icon: Component;
}

/**
 * Tabs of a connection's page; servers also show what is running on them (SQLite has nothing to show),
 * PostgreSQL, MySQL and SQL Server their statement and index statistics.
 */
export function sectionsFor(platform: PlatformId): SectionDef[] {
	// Memcached, etcd, Consul: no session list, their server numbers on the statistics tab.
	if (isKvStore(platform))
		return [
			{ id: 'overview', icon: LayoutGrid },
			{ id: 'performance', icon: Gauge },
			{ id: 'logs', icon: Logs },
		];
	// Bigtable: no sessions to list, its clusters are on the overview.
	if (platform === 'bigtable')
		return [
			{ id: 'overview', icon: LayoutGrid },
			{ id: 'logs', icon: Logs },
		];
	return [
		{ id: 'overview', icon: LayoutGrid },
		...(getPlatform(platform).kind === 'server' ? [{ id: 'activity' as const, icon: Activity }] : []),
		...(hasPerformance(platform) ? [{ id: 'performance' as const, icon: Gauge }] : []),
		{ id: 'logs', icon: Logs },
	];
}
