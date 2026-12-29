/** A collection in mongosh: `db.orders`, `db.getCollection('order items')`, in another database via getSiblingDB. */
export function mongoCollection(table: string, database?: string): string {
	const db = database ? `db.getSiblingDB(${JSON.stringify(database)})` : 'db';
	return /^[A-Za-z_][\w]*$/.test(table) && !['getCollection', 'getSiblingDB', 'getName', 'runCommand', 'stats'].includes(table) ? `${db}.${table}` : `${db}.getCollection(${JSON.stringify(table)})`;
}
