import { javascriptLanguage } from '@codemirror/lang-javascript';
import { LanguageSupport, StreamLanguage, type StringStream } from '@codemirror/language';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';

/** Collection methods offered after `db.<collection>.`. */
const COLLECTION_METHODS = [
	'find',
	'findOne',
	'aggregate',
	'countDocuments',
	'estimatedDocumentCount',
	'distinct',
	'insertOne',
	'insertMany',
	'updateOne',
	'updateMany',
	'replaceOne',
	'deleteOne',
	'deleteMany',
	'findOneAndUpdate',
	'findOneAndReplace',
	'findOneAndDelete',
	'getIndexes',
	'createIndex',
	'dropIndex',
	'stats',
	'drop',
	'renameCollection',
];
/** Cursor methods after `find(…)`. */
const CURSOR_METHODS = ['sort', 'limit', 'skip', 'projection', 'count', 'hint', 'collation', 'maxTimeMS', 'explain'];
/** Methods of `db` itself. */
const DB_METHODS = ['getCollection', 'runCommand', 'adminCommand', 'getCollectionNames', 'getCollectionInfos', 'getName', 'stats', 'serverStatus', 'version', 'createCollection', 'createView', 'dropDatabase'];
/** Query and update operators, offered after `$`. */
const OPERATORS = [
	'$eq',
	'$ne',
	'$gt',
	'$gte',
	'$lt',
	'$lte',
	'$in',
	'$nin',
	'$and',
	'$or',
	'$nor',
	'$not',
	'$exists',
	'$type',
	'$regex',
	'$options',
	'$elemMatch',
	'$size',
	'$all',
	'$expr',
	'$text',
	'$set',
	'$unset',
	'$inc',
	'$push',
	'$pull',
	'$addToSet',
	'$rename',
	'$match',
	'$group',
	'$project',
	'$sort',
	'$limit',
	'$skip',
	'$lookup',
	'$unwind',
	'$count',
	'$addFields',
	'$facet',
	'$sum',
	'$avg',
	'$min',
	'$max',
	'$first',
	'$last',
];

const identifier = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : `getCollection(${JSON.stringify(name)})`);

/** mongosh in the console: JavaScript highlighting and completion of collections, methods and operators. */
export function mongoLanguage(collections: () => string[], fieldsOf: (collection: string) => string[] = () => []): Extension[] {
	const complete = (context: CompletionContext): CompletionResult | null => {
		const before = context.state.sliceDoc(Math.max(0, context.pos - 2000), context.pos);
		const operator = /\$[\w]*$/.exec(before);
		if (operator) return { from: context.pos - operator[0].length, options: OPERATORS.map(label => ({ label, type: 'keyword' })), validFor: /^\$\w*$/ };
		// Field names may be dotted (items.sku); everything else is one word.
		const dotted = /[\w$.]*$/.exec(before)?.[0] ?? '';
		const fieldHead = before.slice(0, before.length - dotted.length);
		// A field name: as a key inside a document ({ | or , |), within a call on a collection.
		if (/[{,]\s*$/.test(fieldHead) && (dotted || context.explicit)) {
			const calls = [...before.matchAll(/db\s*\.\s*(?:getSiblingDB\([^)]*\)\s*\.\s*)?(?:getCollection\(\s*['"`]([^'"`]+)['"`]\s*\)|([\w$]+))\s*\.\s*[\w$]+\s*\(/g)];
			const last = calls[calls.length - 1];
			const fields = last ? fieldsOf(last[1] ?? last[2]) : [];
			if (fields.length) return { from: context.pos - dotted.length, options: fields.map(f => ({ label: /^[A-Za-z_$][\w$]*$/.test(f) ? f : JSON.stringify(f), displayLabel: f, type: 'property', boost: 1 })), validFor: /^[\w$.]*$/ };
		}
		const word = /[\w$]*$/.exec(before)?.[0] ?? '';
		const from = context.pos - word.length;
		const head = before.slice(0, before.length - word.length);
		// Start of a statement: what a statement can begin with (JavaScript's own keywords don't apply).
		if (/(^|[;\n])\s*$/.test(head) && (word || context.explicit))
			return {
				from,
				options: [
					{ label: 'db', type: 'variable', boost: 2 },
					{ label: 'show collections', type: 'keyword' },
					{ label: 'show dbs', type: 'keyword' },
					{ label: 'use', type: 'keyword', apply: 'use ' },
				],
				validFor: /^[\w$]*$/,
			};
		if (/(^|[^\w$.])db\.$/.test(head))
			return {
				from,
				options: [...collections().map(name => ({ label: identifier(name), displayLabel: name, type: 'class', boost: 1 })), ...DB_METHODS.map(label => ({ label, type: 'method' }))],
				validFor: /^[\w$]*$/,
			};
		if (/\)\s*\.$/.test(head)) return { from, options: CURSOR_METHODS.map(label => ({ label, type: 'method' })), validFor: /^[\w$]*$/ };
		if (/(^|[^\w$.])db\.(\w+|getCollection\([^)]*\))\.$/.test(head)) return { from, options: COLLECTION_METHODS.map(label => ({ label, type: 'method' })), validFor: /^[\w$]*$/ };
		return null;
	};
	// Only the JavaScript grammar: its own completions (keywords like `default`, local names) would only get in the way.
	return [new LanguageSupport(javascriptLanguage, javascriptLanguage.data.of({ autocomplete: complete }))];
}

/** A filter or sort document in the data view: JavaScript highlighting, field names and operators. */
export function mongoFilterLanguage(columns: () => { name: string; type?: string }[]): Extension[] {
	const complete = (context: CompletionContext): CompletionResult | null => {
		const operator = context.matchBefore(/\$\w*/);
		if (operator) return { from: operator.from, options: OPERATORS.map(label => ({ label, type: 'keyword' })), validFor: /^\$\w*$/ };
		const word = context.matchBefore(/[\w.]+/);
		if (!word && !context.explicit) return null;
		return { from: word?.from ?? context.pos, options: columns().map(c => ({ label: /^[A-Za-z_$][\w$]*$/.test(c.name) ? c.name : JSON.stringify(c.name), displayLabel: c.name, detail: c.type, type: 'property', boost: 1 })), validFor: /^[\w.]*$/ };
	};
	// Only the JavaScript grammar: its own completions (keywords like `default`, local names) would only get in the way.
	return [new LanguageSupport(javascriptLanguage, javascriptLanguage.data.of({ autocomplete: complete }))];
}

/** Redis commands offered at the start of a line. */
const REDIS_COMMANDS =
	'GET SET MGET MSET DEL UNLINK EXISTS TYPE TTL PTTL EXPIRE PERSIST RENAME KEYS SCAN DBSIZE SELECT INCR INCRBY DECR APPEND STRLEN GETRANGE SETEX SETNX HGET HSET HMGET HGETALL HDEL HKEYS HVALS HLEN HEXISTS HINCRBY HSCAN LPUSH RPUSH LPOP RPOP LRANGE LINDEX LLEN LREM LSET LTRIM SADD SREM SMEMBERS SISMEMBER SCARD SSCAN SINTER SUNION SDIFF ZADD ZREM ZRANGE ZREVRANGE ZRANGEBYSCORE ZSCORE ZRANK ZCARD ZCOUNT ZINCRBY ZSCAN XADD XRANGE XREVRANGE XLEN XREAD XINFO JSON.GET JSON.SET JSON.DEL INFO PING CLIENT CONFIG MEMORY OBJECT SLOWLOG FLUSHDB COMMAND PUBLISH'.split(
		' ',
	);

/** Redis in the console (also Memcached, with its own commands): the command word, strings, numbers and # comments highlighted; commands complete. */
export function redisLanguage(commands: readonly string[] = REDIS_COMMANDS): Extension[] {
	const language = StreamLanguage.define<{ first: boolean }>({
		startState: () => ({ first: true }),
		token(stream: StringStream, state: { first: boolean }) {
			if (stream.sol()) state.first = true;
			if (stream.eatSpace()) return null;
			if (state.first && stream.peek() === '#') {
				stream.skipToEnd();
				return 'comment';
			}
			const quote = stream.peek();
			if (quote === '"' || quote === "'") {
				stream.next();
				let escaped = false;
				for (let ch = stream.next(); ch !== undefined; ch = stream.next()) {
					if (ch === quote && !escaped) break;
					escaped = !escaped && ch === '\\' && quote === '"';
				}
				state.first = false;
				return 'string';
			}
			stream.match(/^\S+/);
			if (state.first) {
				state.first = false;
				return 'keyword';
			}
			return /^-?\d+(\.\d+)?$/.test(stream.current()) ? 'number' : null;
		},
	});
	const complete = (context: CompletionContext): CompletionResult | null => {
		const word = context.matchBefore(/^\s*[\w.]*/);
		if (!word || (word.text.trim() === '' && !context.explicit)) return null;
		return { from: word.to - word.text.trimStart().length, options: commands.map(label => ({ label, type: 'keyword' })), validFor: /^[\w.]*$/ };
	};
	return [language, language.data.of({ autocomplete: complete })];
}
