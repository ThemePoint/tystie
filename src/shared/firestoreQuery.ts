/**
 * Firestore's console language (see main/drivers/firestoreShell): the Node SDK's own chain, read without
 * running any JavaScript. `db.collection('orders').where('total', '>', 100).orderBy('total', 'desc').limit(20)`,
 * `db.collectionGroup('items')…`, `db.doc('users/alice').get()`, `db.collection('users').add({…})`.
 * `db.orders` is short for `db.collection('orders')`. Besides the SDK's methods there are `filter(…)` and
 * `sort(…)`, which take what the data view's filter and sort fields hold (`total > 100 and paid = true`).
 */

/** The document id as a column (Firestore's own name for it in queries). */
export const FIRESTORE_ID = '__name__';
/** A document's full path, in results of collection group queries. */
export const FIRESTORE_PATH = '__path__';

/** Methods that write. */
const WRITES = /\.\s*(add|set|update|create|delete)\s*\(/;

/** The statement without its strings and comments (so `'x.set('` inside a value does not count). */
const codeOnly = (text: string): string =>
	text
		.replace(/\/\/[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^'\\]|\\.)*'/g, "''")
		.replace(/"(?:[^"\\]|\\.)*"/g, '""')
		.replace(/`(?:[^`\\]|\\.)*`/g, '``');

/** Whether a console statement only reads (anything that is not clearly a read counts as a write). */
export function isFirestoreRead(text: string): boolean {
	const code = codeOnly(text).trim();
	if (!/^db\s*\./.test(code)) return false;
	return !WRITES.test(code);
}

/** A collection (or subcollection path) and the data view's filter as a console statement. */
export function firestoreFind(path: string, filter: { where?: string; orderBy?: string }, limit?: number): string {
	const q = (s: string): string => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
	const where = filter.where?.trim();
	const orderBy = filter.orderBy?.trim();
	return `db.collection(${q(path)})${where ? `.filter(${q(where)})` : ''}${orderBy ? `.sort(${q(orderBy)})` : ''}${limit ? `.limit(${limit})` : ''}`;
}

/** Odd number of segments: a collection (`users`, `users/alice/orders`); even: a document. */
export const isCollectionPath = (path: string): boolean => path.split('/').filter(Boolean).length % 2 === 1;
