import type { Connection } from '../../shared/ipc';
import type { Driver, DriverSession, Endpoint } from '../drivers/types';
import { openAzureBlob } from './azure';
import { openGcs } from './gcs';
import { openS3 } from './s3';
import { handleStorage, type ObjectStore } from './store';

/** The one schema of an object store; its tables are the buckets (containers). */
export const BUCKETS_SCHEMA = 'buckets';

const noSql = (): never => {
	throw new Error('Object storage has no queries; open a bucket to browse it');
};

/** An object store as a driver session: buckets for the explorer, `storage` for the bucket browser. */
function storageDriver(open: (connection: Connection, endpoint: Endpoint) => ObjectStore): Driver {
	return {
		async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
			const store = open(connection, endpoint);
			// Proves the login and the endpoint.
			let buckets = await store.buckets().catch(err => {
				store.close();
				throw err;
			});
			return {
				serverVersion: store.label,
				ping: async () => void (buckets = await store.buckets()),
				async listSchemas() {
					buckets = await store.buckets();
					return [{ name: BUCKETS_SCHEMA, tables: buckets.map(name => ({ name, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })) }];
				},
				listObjects: async () => [],
				query: async () => noSql(),
				tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
				diagram: async () => ({ tables: [], relations: [] }),
				tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
				columnCatalog: async () => ({}) as never,
				storage: (request, ui) => handleStorage(store, request, ui, !!connection.readOnly),
				close: async () => store.close(),
			};
		},
	};
}

export const s3Driver = storageDriver((c: Connection, e: Endpoint) => openS3(c, e, { pathStyle: false, label: 'S3' }));
export const minioDriver = storageDriver((c: Connection, e: Endpoint) => openS3(c, e, { pathStyle: true, label: 'MinIO' }));
export const gcsDriver = storageDriver((c: Connection) => openGcs(c));
export const azureBlobDriver = storageDriver((c: Connection, e: Endpoint) => openAzureBlob(c, e));
