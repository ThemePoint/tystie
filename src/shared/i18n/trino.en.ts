/** Trino and Presto: the cluster card on the connection page (see TrinoClusterCard.vue). */
const trinoEn = {
	title: 'Cluster',
	refresh: 'Reload',
	loading: 'Loading the cluster …',
	unavailable: 'The cluster could not be read.',
	nodes: 'Nodes',
	workers: 'Workers',
	version: 'Version',
	running: 'Running',
	queued: 'Queued',
	node: 'Node',
	address: 'Address',
	role: 'Role',
	state: 'State',
	coordinator: 'coordinator',
	worker: 'worker',
	attention: {
		inactive: 'Node {node} is {state}',
		versions: 'Nodes run different versions: {versions}',
		queued: '{n} query waits in the queue | {n} queries wait in the queue',
	},
};

export default trinoEn;
