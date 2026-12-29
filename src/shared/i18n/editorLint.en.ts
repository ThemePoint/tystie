/** Texts of the warnings the SQL editor shows while typing (see shared/sqlLint). */
const editorLintEn = {
	noWhere: '{verb} without WHERE changes every row of the table.',
	eqNull: 'A comparison with {op} NULL is never true. Use {fix}.',
	fixEqNull: 'Replace with {fix}',
	selectStarJoin: 'SELECT * with a join returns the columns of every table, and names can repeat.',
	cartesian: 'No join condition for {name}: every row is combined with every row.',
	crossJoin: 'CROSS JOIN: every row is combined with every row of {name}.',
	notInSubquery: 'NOT IN with a subquery finds no rows once the subquery returns a NULL. NOT EXISTS does not have that problem.',
	unknownTable: '{name} is not in the catalog of this connection.',
	setting: 'Warnings in the editor',
	settingHint: 'Marks risky SQL while typing, such as UPDATE without WHERE or = NULL.',
};

export default editorLintEn;
