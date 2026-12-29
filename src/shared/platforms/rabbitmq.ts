import type { ServerPlatform } from './types';

/**
 * RabbitMQ through its management API (see main/drivers/rabbitmq): the port is the management
 * plugin's (15672; 15671 or 443 use HTTPS), the database the vhost (empty: every vhost the user sees).
 */
export const rabbitmq = {
	id: 'rabbitmq',
	dialect: 'broker',
	label: 'RabbitMQ',
	icon: {
		hex: '#FF6600',
		path: 'M23.035 9.601h-7.677a.956.956 0 0 1-.962-.962V.962A.956.956 0 0 0 13.434 0H10.56a.956.956 0 0 0-.962.962v7.677a.956.956 0 0 1-.962.962H7.677a.956.956 0 0 1-.962-.962V.962A.956.956 0 0 0 5.753 0H2.875a.956.956 0 0 0-.962.962V23.04c0 .53.432.962.962.962h20.16a.956.956 0 0 0 .962-.962V10.563a.956.956 0 0 0-.962-.962zm-3.836 7.677c0 .53-.432.962-.962.962h-1.917a.956.956 0 0 1-.962-.962v-1.917c0-.53.432-.962.962-.962h1.917c.53 0 .962.432.962.962z',
	},
	kind: 'server',
	defaultPort: 15672,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['http', 'https'], style: 'uri' },
	form: { labels: { database: 'vhost' }, hostPlaceholder: 'localhost', databasePlaceholder: '/', extraFields: [{ param: 'pathPrefix', label: 'pathPrefix', placeholder: '/rabbitmq' }] },
} as const satisfies ServerPlatform;
