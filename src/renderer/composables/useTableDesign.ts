import { useExplorer } from './useExplorer';

let newTables = 0;

export function useTableDesign() {
	return {
		/** Opens the structure editor in a tab: of `table`, or of a new table in `schema` (each in a tab of its own). */
		openTableDesign: (connectionId: string, schema: string, table: string | null = null): void => useExplorer().selectDesign({ connectionId, schema, table, id: table ?? `${Date.now().toString(36)}${++newTables}` }),
	};
}
