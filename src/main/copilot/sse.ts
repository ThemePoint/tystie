/** One server-sent event: its `event:` name (if any) and the joined `data:` lines. */
export interface SseEvent {
	event?: string;
	data: string;
}

/** Splits a text/event-stream body into events; comment lines (`: keep-alive`) are skipped. */
export async function* readSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
	const decoder = new TextDecoder();
	let buffer = '';
	const parse = (block: string): SseEvent | null => {
		let event: string | undefined;
		const data: string[] = [];
		for (const line of block.split(/\r?\n/)) {
			if (!line || line.startsWith(':')) continue;
			const colon = line.indexOf(':');
			const field = colon < 0 ? line : line.slice(0, colon);
			const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
			if (field === 'event') event = value;
			else if (field === 'data') data.push(value);
		}
		return data.length ? { event, data: data.join('\n') } : null;
	};
	for await (const chunk of body) {
		buffer += decoder.decode(chunk, { stream: true });
		let end: RegExpExecArray | null;
		while ((end = /\r?\n\r?\n/.exec(buffer))) {
			const block = buffer.slice(0, end.index);
			buffer = buffer.slice(end.index + end[0].length);
			const parsed = parse(block);
			if (parsed) yield parsed;
		}
	}
	buffer += decoder.decode();
	const rest = parse(buffer);
	if (rest) yield rest;
}
