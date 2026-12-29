/** A transaction a console holds open until the user commits or rolls it back (see main/drivers/transactions). */
export interface HeldTransaction {
	/** The console's key (`console:<id>`, `file:<id>`). */
	key: string;
	connectionId: string;
	/** ISO timestamp. */
	startedAt: string;
	/** Rows the statements changed so far. */
	changed: number;
	statements: number;
	/** A statement failed: PostgreSQL then only allows a rollback. */
	failed: boolean;
	/** The server's id of the session holding it (PostgreSQL's backend pid), so the session list can name the console. */
	serverPid?: string;
}

/** Keys are short and plain; they name a console or file, never data. */
export const TRANSACTION_KEY_PATTERN = /^(console|file):[\w-]{1,100}$/;
