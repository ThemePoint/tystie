import { ref } from 'vue';

/** The open definitions dialog of RabbitMQ (one per window): export or import for a vhost. */
const definitionsDialog = ref<{ connectionId: string; vhost: string; mode: 'export' | 'import' } | null>(null);

export function useBrokerDefinitions() {
	return {
		definitionsDialog,
		openDefinitions: (connectionId: string, vhost: string, mode: 'export' | 'import'): void => void (definitionsDialog.value = { connectionId, vhost, mode }),
	};
}
