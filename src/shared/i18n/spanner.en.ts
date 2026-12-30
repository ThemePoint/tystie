/** Google Cloud Spanner: the overview card of instances and databases (see SpannerInstanceCard.vue). */
const spannerEn = {
	title: 'Spanner instances',
	refresh: 'Refresh',
	loading: 'Reading instances …',
	unavailable: 'The instances could not be read.',
	instance: 'Instance',
	config: 'Configuration',
	capacity: 'Compute capacity',
	state: 'State',
	database: 'Database',
	dialect: 'Dialect',
	retention: 'Version retention',
	dropProtection: 'Drop protection',
	on: 'on',
	off: 'off',
	nodes: '{n} node | {n} nodes',
	units: '{n} processing units',
	noInstances: 'This project has no Spanner instance.',
	emulator: 'The emulator has no compute capacity and no backups.',
	attention: {
		instanceState: 'Instance {name} is {state}',
		databaseState: 'Database {name} is {state}',
		noDropProtection: 'Drop protection is off for {n} database | Drop protection is off for {n} databases',
		smallInstance: 'Instance {name} has less than one node ({units} processing units). It is meant for small workloads.',
	},
};

export default spannerEn;
