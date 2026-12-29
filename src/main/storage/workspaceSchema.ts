import { z } from 'zod';
import { RECENT_TABS_MAX, WORKSPACE_NAME_MAX, WORKSPACE_TABS_MAX, WORKSPACE_VERSION, WORKSPACES_MAX, type Workspace } from '../../shared/workspaces';

/**
 * Workspaces and recent tabs as stored in the vault. Both are optional (older vaults have neither) and
 * read leniently: a damaged entry is dropped, never keeps the vault from opening. Entries of a newer
 * format version (`v` above WORKSPACE_VERSION) are kept as they are, so going back to an older tystie
 * does not delete them, but they are not listed.
 */

const id = z.string().min(1).max(100);

export const workspaceTabSchema = z.object({
	kind: z.enum(['table', 'virtual', 'console', 'file', 'diagram', 'compare', 'board', 'object']),
	connectionId: id,
	id: z.string().max(700).optional(),
	schema: z.string().max(500).optional(),
	table: z.string().max(500).optional(),
	where: z.string().max(20_000).optional(),
	orderBy: z.string().max(2000).optional(),
	label: z.string().max(500).optional(),
});

export const workspaceSchema = z.object({
	v: z.literal(WORKSPACE_VERSION),
	id,
	name: z.string().trim().min(1).max(WORKSPACE_NAME_MAX),
	createdAt: z.string().max(40),
	updatedAt: z.string().max(40),
	tabs: z.array(workspaceTabSchema).max(WORKSPACE_TABS_MAX),
	active: z.number().int().min(0).optional(),
	side: z.number().int().min(0).optional(),
}) satisfies z.ZodType<Workspace>;

const isNewer = (item: unknown): boolean => !!item && typeof item === 'object' && typeof (item as { v?: unknown }).v === 'number' && (item as { v: number }).v > WORKSPACE_VERSION;

/** Valid entries (and newer ones untouched), unique by id, at most WORKSPACES_MAX. */
export function normalizeWorkspaces(list: unknown[]): unknown[] {
	const seen = new Set<string>();
	return list
		.flatMap(item => {
			if (isNewer(item)) return [item];
			const parsed = workspaceSchema.safeParse(item);
			return parsed.success ? [parsed.data] : [];
		})
		.filter(item => {
			const key = String((item as { id?: unknown }).id);
			return !seen.has(key) && !!seen.add(key);
		})
		.slice(0, WORKSPACES_MAX);
}

/** The workspaces this version can read. */
export const readableWorkspaces = (list: unknown[] | undefined): Workspace[] => (list ?? []).flatMap(item => (isNewer(item) ? [] : [item as Workspace]));

/** Recent tabs per connection: only valid tabs of connections that exist, at most RECENT_TABS_MAX each. */
export function normalizeRecentTabs(record: Record<string, unknown[]>, connectionIds: Set<string>): Record<string, z.infer<typeof workspaceTabSchema>[]> {
	return Object.fromEntries(
		Object.entries(record)
			.filter(([connectionId]) => connectionIds.has(connectionId))
			.map(([connectionId, tabs]): [string, z.infer<typeof workspaceTabSchema>[]] => [
				connectionId,
				tabs
					.flatMap(tab => {
						const parsed = workspaceTabSchema.safeParse(tab);
						return parsed.success && parsed.data.connectionId === connectionId ? [parsed.data] : [];
					})
					.slice(0, RECENT_TABS_MAX),
			])
			.filter(([, tabs]) => tabs.length > 0),
	);
}
