/** Trino und Presto: die Cluster-Karte auf der Verbindungsseite (siehe TrinoClusterCard.vue). */
const trinoDe = {
	title: 'Cluster',
	refresh: 'Neu laden',
	loading: 'Cluster wird gelesen …',
	unavailable: 'Der Cluster konnte nicht gelesen werden.',
	nodes: 'Knoten',
	workers: 'Worker',
	version: 'Version',
	running: 'Laufend',
	queued: 'Wartend',
	node: 'Knoten',
	address: 'Adresse',
	role: 'Rolle',
	state: 'Zustand',
	coordinator: 'Koordinator',
	worker: 'Worker',
	attention: {
		inactive: 'Knoten {node} ist {state}',
		versions: 'Die Knoten laufen mit verschiedenen Versionen: {versions}',
		queued: '{n} Abfrage wartet in der Warteschlange | {n} Abfragen warten in der Warteschlange',
	},
};

export default trinoDe;
