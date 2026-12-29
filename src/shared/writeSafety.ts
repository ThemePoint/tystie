/** When the console counts the rows an UPDATE / DELETE with WHERE would change, before running it. */
export const ESTIMATE_MODES = ['off', 'nonDev', 'always'] as const;
export type EstimateMode = (typeof ESTIMATE_MODES)[number];

/** The console's safety net for statements that write (Settings → General). */
export interface WriteSafety {
	/** Ask before UPDATE / DELETE without WHERE, TRUNCATE and DROP. */
	confirmUnfiltered: boolean;
	/** `nonDev`: on every connection whose environment is not "development". */
	estimate: EstimateMode;
	/** More rows than this: show the number and ask. */
	rowThreshold: number;
	/** On protected environments, writes run in a transaction that is committed or rolled back by hand. */
	protectedTransactions: boolean;
}

export const DEFAULT_WRITE_SAFETY: WriteSafety = { confirmUnfiltered: true, estimate: 'always', rowThreshold: 1000, protectedTransactions: false };
export const ROW_THRESHOLD_MAX = 1_000_000_000;
