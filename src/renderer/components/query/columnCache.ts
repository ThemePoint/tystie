/** Column names per connection for completion, kept for the session (not stored). */
const cache = new Map<string, Record<string, Record<string, string[]>>>();

export const useColumnCache = (): typeof cache => cache;
