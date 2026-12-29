import { ref, shallowRef } from 'vue';
import type { QueryResult } from '../../../shared/ipc';

/** Result, error and loading state of one query at a time; a newer run wins over an older one. */
export function useQueryRunner() {
	const result = shallowRef<QueryResult | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	let latest = 0;

	async function run(execute: () => Promise<QueryResult>): Promise<void> {
		const ticket = ++latest;
		loading.value = true;
		error.value = '';
		try {
			const next = await execute();
			if (ticket === latest) result.value = next;
		} catch (err) {
			if (ticket === latest) error.value = (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
		} finally {
			if (ticket === latest) loading.value = false;
		}
	}
	return { result, error, loading, run };
}
