import { z } from 'zod';
import { DB_ENGINES } from '../../shared/ipc';
import {
	QUERY_BOOK_DESCRIPTION_MAX,
	QUERY_BOOK_FOLDER_MAX,
	QUERY_BOOK_MAX,
	QUERY_BOOK_NAME_MAX,
	QUERY_BOOK_PREFIX_PATTERN,
	QUERY_BOOK_SQL_MAX,
	QUERY_BOOK_TAG_MAX,
	QUERY_BOOK_TAGS_MAX,
	type QueryBookEntry,
	type QueryBookInput,
} from '../../shared/queryBook';
import { PARAM_SPEC_CHOICE_MAX, PARAM_SPEC_CHOICES_MAX, PARAM_SPEC_DEFAULT_MAX, PARAM_SPEC_KINDS, PARAM_SPEC_NAME_PATTERN, PARAM_SPECS_MAX, type ParamSpec } from '../../shared/paramSpecs';

/**
 * Query Book entries as stored in the vault (`VaultData.queryBook`). Optional in older vaults, so no
 * format version change. The window's input is checked strictly (unknown keys refused), stored entries
 * with the same rules but extra keys of a later version dropped.
 */

const id = z.string().min(1).max(100);
const optionalText = (max: number) => z.string().trim().max(max).optional();

const specName = z.string().regex(PARAM_SPEC_NAME_PATTERN);
/** Typed parameters of a snippet (and of a console opened from one); names are unique. */
export const paramSpecsSchema = z
	.array(
		z.object({
			name: specName,
			kind: z.enum(PARAM_SPEC_KINDS),
			default: z.string().max(PARAM_SPEC_DEFAULT_MAX).optional(),
			choices: z.array(z.string().min(1).max(PARAM_SPEC_CHOICE_MAX)).max(PARAM_SPEC_CHOICES_MAX).optional(),
			parent: specName.optional(),
		}),
	)
	.max(PARAM_SPECS_MAX)
	.refine(specs => new Set(specs.map(s => s.name)).size === specs.length, 'a parameter is typed once') satisfies z.ZodType<ParamSpec[]>;

const fields = {
	name: z.string().trim().min(1).max(QUERY_BOOK_NAME_MAX),
	sql: z.string().max(QUERY_BOOK_SQL_MAX),
	engine: z.enum(DB_ENGINES).optional(),
	tags: z
		.array(
			z
				.string()
				.trim()
				.min(1)
				.max(QUERY_BOOK_TAG_MAX)
				.refine(tag => !tag.includes(','), 'a tag has no comma'),
		)
		.max(QUERY_BOOK_TAGS_MAX)
		.optional(),
	folder: optionalText(QUERY_BOOK_FOLDER_MAX),
	categoryId: id.optional(),
	description: optionalText(QUERY_BOOK_DESCRIPTION_MAX),
	prefix: z.string().regex(QUERY_BOOK_PREFIX_PATTERN, 'one word: letters, digits, _ and -').optional(),
	params: paramSpecsSchema.optional(),
};

export const queryBookEntrySchema = z.object({ id, ...fields, createdAt: z.string().max(40), updatedAt: z.string().max(40) }) satisfies z.ZodType<QueryBookEntry>;

export const queryBookInputSchema = z.strictObject({ id: id.optional(), ...fields }) satisfies z.ZodType<QueryBookInput>;

/** Empty optional fields are left out instead of stored as "" or []. */
function compact(input: z.infer<typeof queryBookInputSchema>): Omit<QueryBookEntry, 'id' | 'createdAt' | 'updatedAt'> {
	return {
		name: input.name,
		sql: input.sql,
		...(input.engine ? { engine: input.engine } : {}),
		...(input.tags?.length ? { tags: [...new Set(input.tags)] } : {}),
		...(input.folder ? { folder: input.folder } : {}),
		...(input.categoryId ? { categoryId: input.categoryId } : {}),
		...(input.description ? { description: input.description } : {}),
		...(input.prefix ? { prefix: input.prefix } : {}),
		...(input.params?.length ? { params: input.params } : {}),
	};
}

/**
 * The entry to store for the window's `raw` input: a new one (no or unknown id gets `newId`) or a change
 * of one in `existing`, which keeps its creation time. Throws on invalid input.
 */
export function entryFromInput(raw: unknown, existing: QueryBookEntry[], newId: () => string, now: string = new Date().toISOString()): QueryBookEntry {
	const input = queryBookInputSchema.parse(raw);
	const known = input.id ? existing.find(e => e.id === input.id) : undefined;
	if (!known && existing.length >= QUERY_BOOK_MAX) throw new Error(`At most ${QUERY_BOOK_MAX} snippets`);
	return queryBookEntrySchema.parse({ id: known?.id ?? newId(), ...compact(input), createdAt: known?.createdAt ?? now, updatedAt: now });
}
