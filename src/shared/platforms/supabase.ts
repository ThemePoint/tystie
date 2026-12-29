import type { ServerPlatform } from './types';

/** Supabase: PostgreSQL (direct on 5432 or through the Supavisor pooler); TLS on by default. */
export const supabase = {
	id: 'supabase',
	dialect: 'postgres',
	variantOf: 'postgres',
	sameServer: true,
	label: 'Supabase',
	icon: {
		hex: '#3FCF8E',
		path: 'M11.9 1.036c-.015-.986-1.26-1.41-1.874-.637L.764 12.05C-.33 13.427.65 15.455 2.409 15.455h9.579l.113 7.51c.014.985 1.259 1.408 1.873.636l9.262-11.653c1.093-1.375.113-3.403-1.645-3.403h-9.642z',
	},
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['supabase'], style: 'uri', hosts: ['.supabase.co', '.supabase.com'] },
	form: { hostPlaceholder: 'db.xxxx.supabase.co', databasePlaceholder: 'postgres' },
} as const satisfies ServerPlatform;
