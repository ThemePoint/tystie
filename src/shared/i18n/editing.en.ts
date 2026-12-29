/** Texts of editing results: undo / redo, changing several cells, and editable console results. */
const editingEn = {
	undo: 'Undo (⌘Z)',
	redo: 'Redo (⇧⌘Z)',
	skipped: '1 cell skipped. Keys and read-only columns stay as they are. | {n} cells skipped. Keys and read-only columns stay as they are.',
	console: {
		editable: 'Editable',
		editableHint: 'The result comes from the table {table} with a primary key. Rows are found by {key}. Computed and renamed columns stay read-only.',
		readOnlyColumns: '1 column read-only | {n} columns read-only',
		readOnly: 'Read-only',
		reasons: {
			statement: 'Only plain SELECTs from one table can be edited, without JOIN, UNION or subqueries.',
			grouped: 'Grouped or aggregated results (GROUP BY, DISTINCT, aggregate or window functions) can not be edited.',
			table: 'The structure of the table could not be loaded.',
			noPrimaryKey: 'The table {table} has no primary key.',
			keyMissing: 'The primary key is missing from the result: {columns}. Select these columns under their own names.',
			view: '{table} is a view.',
			route: 'Rows can not be changed via the Data API.',
			connection: 'The connection is read-only.',
			transaction: 'This console holds an open transaction. Commit or roll it back first, then cells can be edited.',
		},
	},
};

export default editingEn;
