/**
 * The document view (renderer/components/data/DocumentView): documents as typed trees to read, and in
 * mongosh syntax (`ObjectId('…')`, `ISODate('…')`) to edit, so no BSON type is lost on the way.
 */

/** One value of a document: an object or array with its children, or a scalar with its BSON type. */
export type DocNode = { kind: 'object'; entries: [key: string, node: DocNode][] } | { kind: 'array'; items: DocNode[] } | { kind: 'value'; type: string; text: string };

export interface DocItem {
	/** The `_id` as canonical Extended JSON: sent back to name the document. */
	id: string;
	/** The `_id` as shown (`ObjectId('…')`, a number, a string). */
	idText: string;
	tree: DocNode;
	/** The whole document in mongosh syntax, formatted: what the editor starts with. */
	source: string;
	/** Its top-level fields, each in mongosh syntax with its BSON type: the panel edits them one by one. */
	fields: DocField[];
}

export interface DocField {
	key: string;
	type: string;
	source: string;
}

export interface DocPage {
	docs: DocItem[];
	/** More documents after this page. */
	more: boolean;
}

export type DocumentsRequest =
	| { op: 'find'; schema: string; table: string; where: string; orderBy: string; limit: number; offset: number }
	/** The document replaced by `source` (mongosh syntax); its `_id` stays. */
	| { op: 'replace'; schema: string; table: string; id: string; source: string }
	/** A new document; without `_id` the server gives it an ObjectId. */
	| { op: 'insert'; schema: string; table: string; source: string }
	| { op: 'delete'; schema: string; table: string; id: string }
	/** Firestore's explorer: under a collection path its documents (from `after` on), under a document path its subcollections. */
	| { op: 'children'; schema: string; table: string; limit: number; after?: string };

/** What lies below a Firestore path: document ids (of a collection) or subcollection ids (of a document). */
export interface DocChildren {
	documents: string[];
	collections: string[];
	/** More documents after these. */
	more: boolean;
}

export type DocumentsResponse = DocPage | DocItem | DocChildren | null;
