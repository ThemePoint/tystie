import type { ServerPlatform } from './types';

/**
 * Grafana Loki over its HTTP API (see main/drivers/loki): labels and their values in the explorer,
 * LogQL in the console with the time range bar, log lines in the log view and metric queries as
 * charts. Read-only by nature. The database field is a path prefix for gateways that put the API
 * under a path. A login is Basic auth (user and password, e.g. Grafana Cloud's user ID and token) or
 * a bearer token (the password without a user). `tenant` is sent as X-Scope-OrgID (multi-tenant
 * Loki), `headers` adds headers of its own.
 */
export const loki = {
	id: 'loki',
	dialect: 'loki',
	label: 'Grafana Loki',
	icon: {
		hex: '#F46800',
		path: 'M2.5 4h4v2.5h-4zm0 4.5h4V11h-4zM2.5 13h4v2.5h-4zm0 4.5h4V20h-4zM8.5 4h13v2.5h-13zm0 4.5h9V11h-9zm0 4.5h11v2.5h-11zm0 4.5h6V20h-6z',
	},
	kind: 'server',
	defaultPort: 3100,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['loki'], style: 'uri' },
	form: {
		labels: { database: 'pathPrefix', password: 'passwordOrToken' },
		hostPlaceholder: 'localhost',
		databasePlaceholder: '/',
		authLabels: { password: 'basicOrBearer' },
		extraFields: [
			{ param: 'tenant', label: 'lokiTenant', placeholder: 'optional' },
			{ param: 'headers', label: 'httpHeaders', placeholder: 'X-Custom: value' },
		],
	},
} as const satisfies ServerPlatform;
