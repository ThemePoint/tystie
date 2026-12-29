/** First line of a statement without comments, as a short label (result tabs, compare). */
export const statementPreview = (sql: string): string =>
	sql
		.replace(/--[^\n]*/g, '')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\s+/g, ' ')
		.trim();

/** Parameter values of a run as a short label, e.g. `customer_id = 5, status = paid`. */
export const paramsPreview = (params?: Record<string, { type: string; value: string }>): string =>
	Object.entries(params ?? {})
		.map(([name, v]) => `${name.startsWith('$') ? name : name} = ${v.type === 'null' ? 'NULL' : v.value.length > 20 ? `${v.value.slice(0, 19)}…` : v.value}`)
		.join(', ');
