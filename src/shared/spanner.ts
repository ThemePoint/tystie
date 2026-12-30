/**
 * Google Cloud Spanner: console commands the driver answers itself from the admin API (see
 * main/drivers/spanner), so the overview card works on read-only connections too and the same
 * lists can be read in the console.
 */

/** Instances of the project: instance, config, nodes, processing_units, state, edition. */
export const SPANNER_INSTANCES_COMMAND = 'SHOW SPANNER INSTANCES';
/** Databases of the instances: schema, dialect, state, drop_protection, version_retention, default_leader. */
export const SPANNER_DATABASES_COMMAND = 'SHOW SPANNER DATABASES';

/** Which of the commands `sql` is (case and spaces do not matter, a trailing semicolon neither). */
export function spannerCommand(sql: string): 'instances' | 'databases' | null {
	const text = sql.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ').toUpperCase();
	if (text === SPANNER_INSTANCES_COMMAND) return 'instances';
	if (text === SPANNER_DATABASES_COMMAND) return 'databases';
	return null;
}

/** Processing units below this are a fraction of one node (1000 units = 1 node). */
export const SPANNER_UNITS_PER_NODE = 1000;
