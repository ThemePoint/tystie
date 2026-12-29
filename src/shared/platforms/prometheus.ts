import type { ServerPlatform } from './types';

/**
 * Prometheus and what speaks its HTTP API (Thanos, Mimir, Cortex, VictoriaMetrics, Grafana Cloud;
 * see main/drivers/prometheus). Read-only by nature. The database field is a path prefix for APIs
 * that are not at the root (`/api/prom` on Grafana Cloud and Mimir, `/select/0/prometheus` on
 * VictoriaMetrics cluster). A login is Basic auth (user and password) or a bearer token (the
 * password without a user). `headers` adds headers of its own, e.g. `X-Scope-OrgID: tenant-1`.
 */
export const prometheus = {
	id: 'prometheus',
	dialect: 'prometheus',
	label: 'Prometheus',
	icon: {
		hex: '#E6522C',
		path: 'M12 0C5.373 0 0 5.372 0 12c0 6.627 5.373 12 12 12s12-5.373 12-12c0-6.628-5.373-12-12-12zm0 22.46c-1.885 0-3.414-1.26-3.414-2.814h6.828c0 1.553-1.528 2.813-3.414 2.813zm5.64-3.745H6.36v-2.046h11.28v2.046zm-.04-3.098H6.391c-.037-.043-.075-.086-.111-.13-1.155-1.401-1.427-2.133-1.69-2.879-.005-.025 1.4.287 2.395.511 0 0 .513.119 1.262.255-.72-.843-1.147-1.915-1.147-3.01 0-2.406 1.845-4.508 1.18-6.207.648.053 1.34 1.367 1.387 3.422.689-.951.977-2.69.977-3.755 0-1.103.727-2.385 1.454-2.429-.648 1.069.168 1.984.894 4.256.272.854.237 2.29.447 3.201.07-1.892.395-4.652 1.595-5.605-.529 1.2.079 2.702.494 3.424.671 1.164 1.078 2.047 1.078 3.716a4.642 4.642 0 01-1.11 2.996c.792-.149 1.34-.283 1.34-.283l2.573-.502s-.374 1.538-1.81 3.019z',
	},
	kind: 'server',
	defaultPort: 9090,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['prometheus'], style: 'uri' },
	form: {
		labels: { database: 'pathPrefix', password: 'passwordOrToken' },
		hostPlaceholder: 'localhost',
		databasePlaceholder: '/api/prom',
		authLabels: { password: 'basicOrBearer' },
		extraFields: [{ param: 'headers', label: 'httpHeaders', placeholder: 'X-Scope-OrgID: tenant-1' }],
	},
} as const satisfies ServerPlatform;
