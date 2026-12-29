import { z } from 'zod';
import type { CascadeRequest, CascadeResponse } from '../../shared/rowCascade';
import { MAX_CASCADE_KEYS, supportsCascade } from '../../shared/rowCascade';
import type { PlatformId } from '../../shared/platforms';
import { getVaultData } from '../storage/vaultStore';
import { connectionLog } from '../logger';
import { loadEdges, sessionIo } from './fkGraph';
import { buildPlan } from './rowCascade';
import { withSession } from './sessions';
import type { DriverSession } from './types';

/**
 * "Delete with dependent rows" and "update a key everywhere" (shared/rowCascade): plans with real
 * queries, runs the plan in one transaction. Applying plans again and runs only when the statements
 * are the ones the preview showed; each statement must change the rows counted for it.
 */

const cell = z.string().max(10_000).nullable();
const key = z.record(z.string().max(500), cell);
const requestSchema = z.discriminatedUnion('kind', [
	z.object({
		op: z.enum(['plan', 'apply']),
		kind: z.literal('delete'),
		schema: z.string().max(500),
		table: z.string().max(500),
		keys: z.array(key).max(MAX_CASCADE_KEYS),
		choices: z.record(z.string().max(2000), z.enum(['delete', 'null', 'default'])),
		expected: z.array(z.string()).max(100_000).optional(),
	}),
	z.object({
		op: z.enum(['plan', 'apply']),
		kind: z.literal('updateKey'),
		schema: z.string().max(500),
		table: z.string().max(500),
		key,
		values: key,
		expected: z.array(z.string()).max(100_000).optional(),
	}),
]);

/** Plans (and with `apply` runs) a request on an open session. */
export async function cascadeOnSession(session: DriverSession, engine: PlatformId, request: CascadeRequest): Promise<CascadeResponse> {
	if (!supportsCascade(engine)) throw new Error('Foreign keys of this database can not be followed');
	const io = sessionIo(session, engine, await loadEdges(session, engine));
	const { plan, run } = await buildPlan(io, request);
	plan.transactional = !!session.transaction;
	if (request.op === 'plan') return { op: 'plan', plan };
	if (plan.refusal) throw new Error('This can not be done any more. Check the preview again');
	if (!session.transaction) throw new Error('This connection can not run the statements in one transaction');
	const expected = request.expected ?? [];
	if (plan.statements.length !== expected.length || plan.statements.some((s, i) => s.sql !== expected[i])) throw new Error('The rows changed since the preview. Check the preview again');
	let changed = 0;
	await session.transaction(async exec => {
		for (const statement of run) {
			const n = await exec(statement.sql, statement.params);
			// The message names no values: it ends up in the log.
			if (statement.rows !== null && n !== statement.rows) throw new Error(`A statement changed ${n} rows instead of ${statement.rows}. The rows changed since the preview, nothing was changed`);
			if (statement.rows !== null) changed += n;
		}
	});
	return { op: 'apply', plan, changed };
}

export async function rowCascade(id: string, input: unknown): Promise<CascadeResponse> {
	const request = requestSchema.parse(input) as CascadeRequest;
	const connection = getVaultData().connections.find(c => c.id === id);
	if (!connection) throw new Error('Unknown connection');
	if (request.op === 'apply' && connection.readOnly) throw new Error('This connection is read-only');
	const what = request.kind === 'delete' ? 'Delete with dependent rows' : 'Key update everywhere';
	const log = connectionLog(id);
	try {
		const response = await withSession(id, s => cascadeOnSession(s, connection.engine, request));
		// Counts only: the log never holds keys or statements.
		if (response.op === 'apply') log.info(`${what}: ${response.plan.statements.length} statements, ${response.changed} rows changed`);
		return response;
	} catch (err) {
		if (request.op === 'apply') log.warn(`${what} failed (rolled back)`);
		throw err;
	}
}
