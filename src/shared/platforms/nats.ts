import type { ServerPlatform } from './types';

/**
 * NATS through its official client (see main/drivers/nats), with JetStream streams, key/value buckets
 * and object stores when the server has JetStream on. Host and port are the first server; `servers`
 * lists more. The `password` login is refined by `natsAuth`: user and password, a token, an NKey seed
 * or a creds file (JWT and seed, read in main when connecting). `monitor` is the HTTP monitoring port,
 * only used for the connection count when the system account does not answer.
 */
export const nats = {
	id: 'nats',
	dialect: 'nats',
	label: 'NATS',
	icon: { hex: '#27AAE1', path: 'M12.004 0H.404v18.807h9.938l1.714 1.602v-.026L15.966 24v-5.193h7.63V0H12.003zm7.578 14.45H15.38L6.898 6.519v7.93H4.116V4.376h4.349l8.344 7.784V4.375h2.773V14.45z' },
	kind: 'server',
	defaultPort: 4222,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['nats', 'tls'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		hideDatabase: true,
		authLabels: { password: 'natsLogin' },
		extraFields: [
			{
				param: 'natsAuth',
				label: 'natsAuth',
				auth: ['password'],
				options: [
					{ value: '', label: 'natsUserPassword' },
					{ value: 'token', label: 'natsToken' },
					{ value: 'nkey', label: 'natsNkey' },
					{ value: 'creds', label: 'natsCreds' },
				],
			},
			{ param: 'servers', label: 'moreServers', placeholder: 'nats2:4222, nats3:4222' },
			{ param: 'credsFile', label: 'natsCredsFile', placeholder: '~/.nkeys/creds/user.creds', auth: ['password'], when: { param: 'natsAuth', values: ['creds'] }, file: true },
			{ param: 'monitor', label: 'natsMonitor', placeholder: 'http://localhost:8222' },
		],
		loginVariants: {
			param: 'natsAuth',
			variants: {
				'': { user: true, secret: 'password' },
				token: { user: false, secret: 'token' },
				nkey: { user: false, secret: 'natsSeed' },
				creds: { user: false, secret: null },
			},
		},
	},
} as const satisfies ServerPlatform;
