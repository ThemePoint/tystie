import type { ServerPlatform } from './types';

/**
 * Search engines and CouchDB over their HTTP APIs (see main/drivers/restCommon and one driver each).
 * Indexes, collections, cores and databases are tables. The console takes requests like OpenSearch's
 * Dev Tools (`POST indexes/products/search` with a JSON body below) and a small SQL over one table
 * (`select * from products where price < 50 order by price desc limit 20`, `delete from …`, `drop table …`),
 * which the driver turns into the platform's own filter syntax. The data view filters with that SQL too,
 * or with the platform's own syntax as typed.
 */

/** Meilisearch 1.x: the API key (master or search/admin key) in the password field, or none on a dev instance. */
export const meilisearch = {
	id: 'meilisearch',
	dialect: 'rest',
	label: 'Meilisearch',
	icon: {
		hex: '#FF5CAA',
		path: 'm6.505 18.998 4.434-11.345a4.168 4.168 0 0 1 3.882-2.651h2.674l-4.434 11.345a4.169 4.169 0 0 1-3.883 2.651H6.505Zm6.505 0 4.434-11.345a4.169 4.169 0 0 1 3.883-2.651H24l-4.434 11.345a4.168 4.168 0 0 1-3.882 2.651H13.01Zm-13.01 0L4.434 7.653a4.168 4.168 0 0 1 3.882-2.651h2.674L6.556 16.347a4.169 4.169 0 0 1-3.883 2.651H0Z',
	},
	kind: 'server',
	defaultPort: 7700,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['meilisearch', 'meili'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		labels: { database: 'indexPattern', password: 'apiToken' },
		databasePlaceholder: '* (all indexes)',
		hideUser: true,
		authLabels: { password: 'apiToken' },
		extraFields: [{ param: 'pathPrefix', label: 'pathPrefix', placeholder: '/' }],
	},
} as const satisfies ServerPlatform;

/** Typesense 0.25 and later: always an API key (sent as X-TYPESENSE-API-KEY). Aliases are its views. */
export const typesense = {
	id: 'typesense',
	dialect: 'rest',
	label: 'Typesense',
	icon: { hex: '#D90368' },
	kind: 'server',
	defaultPort: 8108,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['typesense'], style: 'uri', hosts: ['.typesense.net'] },
	form: {
		hostPlaceholder: 'localhost',
		labels: { database: 'indexPattern', password: 'apiToken' },
		databasePlaceholder: '* (all collections)',
		hideUser: true,
		authLabels: { password: 'apiToken' },
		extraFields: [{ param: 'pathPrefix', label: 'pathPrefix', placeholder: '/' }],
	},
} as const satisfies ServerPlatform;

/** Apache Solr 8 and 9: cores of a standalone server or collections of SolrCloud, basic auth or none. */
export const solr = {
	id: 'solr',
	dialect: 'rest',
	label: 'Apache Solr',
	icon: {
		hex: '#D9411E',
		path: 'M20.741 3.8L8.926 16.573l14.849-6.851A11.979 11.979 0 0 0 20.741 3.8M11.975 0c-1.637 0-3.197.328-4.619.921l-1.585 13.36L13.693.124A12.168 12.168 0 0 0 11.975 0m11.918 10.459l-14.07 7.874 13.201-1.566a11.976 11.976 0 0 0 .869-6.308m-5.188 11.527a12.084 12.084 0 0 0 3.8-4.16l-12.374 2.457 8.574 1.703zM14.417.249L7.53 15.177 20.306 3.36A11.978 11.978 0 0 0 14.417.249M12.98 24a11.938 11.938 0 0 0 3.774-.945l-6.931-.822L12.98 24zM1.016 7.08a11.944 11.944 0 0 0-1.013 3.864l1.867 3.337-.854-7.201zm5.298-5.665a12.076 12.076 0 0 0-4.236 3.784l1.743 8.773L6.314 1.415z',
	},
	kind: 'server',
	defaultPort: 8983,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['solr'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		labels: { database: 'indexPattern' },
		databasePlaceholder: '* (all cores)',
		extraFields: [{ param: 'pathPrefix', label: 'pathPrefix', placeholder: '/solr' }],
	},
} as const satisfies ServerPlatform;

/** Apache CouchDB 2.x and 3.x: databases are tables, design document views their views. Basic auth or a session cookie. */
export const couchdb = {
	id: 'couchdb',
	dialect: 'rest',
	label: 'Apache CouchDB',
	icon: {
		hex: '#E42528',
		path: 'M19.5 14.625c0 .995-.524 1.482-1.5 1.5H6c-.976-.018-1.5-.505-1.5-1.5s.524-1.482 1.5-1.5h12c.976.018 1.5.505 1.5 1.5m-1.5 2.25H6c-.976.018-1.5.505-1.5 1.5s.524 1.482 1.5 1.5h12c.976-.018 1.5-.505 1.5-1.5s-.524-1.482-1.5-1.5m3.75-8.248v-.001c-.976.017-1.5.504-1.5 1.499v8.25c0 .995.524 1.482 1.5 1.5v-.002c1.464-.052 2.25-1.514 2.25-4.498v-3.75c0-1.99-.786-2.964-2.25-2.998m-19.5-.001C.786 8.662 0 9.637 0 11.626v3.75c0 2.984.786 4.446 2.25 4.498v.001c.976-.017 1.5-.504 1.5-1.499v-8.25c0-.995-.524-1.482-1.5-1.5m19.5-.75c0-2.486-1.31-3.705-3.75-3.748v-.002H6v.002c-2.44.043-3.75 1.262-3.75 3.748v.001c1.464.026 2.25.757 2.25 2.249s.786 2.223 2.25 2.249v.001h10.5v-.001c1.464-.026 2.25-.757 2.25-2.249s.786-2.223 2.25-2.249z',
	},
	kind: 'server',
	defaultPort: 5984,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['couchdb'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		labels: { database: 'indexPattern' },
		databasePlaceholder: '* (all databases)',
		extraFields: [
			{
				param: 'couchLogin',
				label: 'couchLogin',
				options: [
					{ value: 'basic', label: 'couchLoginBasic' },
					{ value: 'cookie', label: 'couchLoginCookie' },
				],
				auth: ['password'],
			},
			{ param: 'pathPrefix', label: 'pathPrefix', placeholder: '/' },
		],
	},
} as const satisfies ServerPlatform;
