import { execFile } from 'node:child_process';
import { ALL_REGIONS, CLOUD_SCAN_MAX_SCOPES, type CloudImportProvider, type CloudImportStatus, type CloudScanRequest, type ImportCandidate, type ImportSource } from '../../shared/importers';
import log from '../logger';
import { IMPORT_TOOLS, missingToolMessage, type CliTool } from '../../shared/cliTools';
import { toolCommand, toolEnv } from '../cloud/toolEnv';
import { commandInvocation, platform } from '../platform';

/**
 * Databases in the cloud, found through the providers' own CLIs (gcloud, aws, az) with the account
 * they are signed in with. Only list and describe commands run; nothing is created or changed, and
 * nothing goes anywhere but to the CLIs. The log names counts, never accounts, projects or hosts.
 */

const STATUS_TIMEOUT_MS = 15_000;
const SCAN_TIMEOUT_MS = 30_000;
/** CLIs running at once while searching several projects or servers. */
const PARALLEL = 6;

const LOGIN: Record<CloudImportProvider, string> = { gcp: 'gcloud auth login', aws: 'aws configure sso', azure: 'az login' };
const BINARY = IMPORT_TOOLS;

/** The CLIs' PATH (custom paths of Settings → Tools first), without colours, prompts or update notices in the output. */
const cliEnv = (): NodeJS.ProcessEnv => ({ ...toolEnv(), AZURE_CORE_NO_COLOR: 'true', AZURE_CORE_ONLY_SHOW_ERRORS: 'true' });

class CliError extends Error {
	constructor(
		message: string,
		readonly missing: boolean = false,
	) {
		super(message);
	}
}

function run(binary: CliTool, args: string[], timeout: number = SCAN_TIMEOUT_MS): Promise<string> {
	return new Promise((resolve, reject) => {
		let cmd: ReturnType<typeof commandInvocation>;
		try {
			// gcloud.cmd and az.cmd on Windows run through cmd.exe with checked arguments (see platform.ts).
			cmd = commandInvocation(toolCommand(binary), args);
		} catch (err) {
			return reject(new CliError((err as Error).message));
		}
		execFile(cmd.file, cmd.args, { timeout, maxBuffer: 32 * 1024 * 1024, env: cliEnv(), windowsHide: true, windowsVerbatimArguments: cmd.windowsVerbatimArguments }, (err, stdout, stderr) => {
			if (!err) return resolve(stdout);
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new CliError(missingToolMessage(binary, platform), true));
			const last = (stderr || err.message)
				.trim()
				.split('\n')
				.map(l => l.trim())
				.filter(Boolean);
			reject(new CliError(err.killed ? `${binary} did not answer in time` : (last.find(l => /^(ERROR|An error occurred)/.test(l)) ?? last.pop() ?? `${binary} failed`).replace(/^ERROR:\s*/, '')));
		});
	});
}
const json = async <T>(binary: CliTool, args: string[], timeout?: number): Promise<T> => JSON.parse((await run(binary, args, timeout)) || 'null') as T;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** Runs `fn` over `items`, PARALLEL at a time. */
async function eachLimit<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i]);
			}
		}),
	);
	return out;
}

/** A service that is off, or not allowed for this account, has nothing to import: left out quietly. */
const quiet = async (work: Promise<ImportCandidate[]>): Promise<ImportCandidate[]> => work.catch(() => []);

// ---- Google Cloud ----

async function gcpStatus(): Promise<CloudImportStatus> {
	const accounts = await json<unknown[]>('gcloud', ['auth', 'list', '--format=json'], STATUS_TIMEOUT_MS);
	const account = str(obj(arr(accounts).find(a => obj(a).status === 'ACTIVE')).account);
	if (!account) return { provider: 'gcp', state: 'loggedOut', scopes: [], command: LOGIN.gcp };
	const [current, projects] = await Promise.all([
		run('gcloud', ['config', 'get-value', 'project'], STATUS_TIMEOUT_MS).catch(() => ''),
		json<unknown[]>('gcloud', ['projects', 'list', '--format=json(projectId,name)', '--sort-by=projectId'], STATUS_TIMEOUT_MS),
	]);
	const scopes = arr(projects).map(p => ({ id: str(obj(p).projectId), label: str(obj(p).name) || str(obj(p).projectId) }));
	return { provider: 'gcp', state: 'ready', account, scopes, defaultScope: current.trim() || scopes[0]?.id };
}

/** Cloud SQL, AlloyDB, Memorystore and BigQuery of one project; only services that are on are asked. */
async function gcpProject(project: string): Promise<ImportCandidate[]> {
	const enabled = await run('gcloud', ['services', 'list', '--enabled', `--project=${project}`, '--format=value(config.name)'])
		.then(out => new Set(out.split('\n').map(s => s.trim())))
		.catch(() => null);
	const on = (service: string): boolean => !enabled || enabled.has(service);
	const parts = await Promise.all([
		on('sqladmin.googleapis.com') ? quiet(gcpCloudSql(project)) : [],
		on('alloydb.googleapis.com') ? quiet(gcpAlloyDb(project)) : [],
		on('redis.googleapis.com') ? quiet(gcpRedis(project)) : [],
		on('storage.googleapis.com') || on('storage-api.googleapis.com') ? quiet(gcpStorage(project)) : [],
		enabled?.has('spanner.googleapis.com') ? quiet(gcpSpanner(project)) : [],
		// BigQuery is the project itself; only offered when it is in use there.
		enabled?.has('bigquery.googleapis.com')
			? [{ key: `gcp:${project}:bigquery`, name: `BigQuery · ${project}`, engine: 'bigquery' as const, database: project, user: '', host: 'bigquery.googleapis.com', port: 443, auth: 'google-iam', folder: project }]
			: [],
	]);
	return parts.flat();
}

/** Spanner: one connection per instance (its databases are the schemas). */
async function gcpSpanner(project: string): Promise<ImportCandidate[]> {
	const list = arr(await json<unknown[]>('gcloud', ['spanner', 'instances', 'list', `--project=${project}`, '--format=json(name,displayName)']));
	return list.map(obj).map(i => {
		const instance = str(i.name).split('/').pop() ?? '';
		return {
			key: `gcp:${project}:spanner:${instance}`,
			name: `Spanner · ${str(i.displayName) || instance}`,
			engine: 'spanner' as const,
			host: 'spanner.googleapis.com',
			port: 443,
			database: project,
			user: '',
			auth: 'google-iam',
			folder: project,
			params: { instance },
		};
	});
}

async function gcpCloudSql(project: string): Promise<ImportCandidate[]> {
	const list = arr(await json<unknown[]>('gcloud', ['sql', 'instances', 'list', `--project=${project}`, '--format=json']));
	return list.flatMap((raw): ImportCandidate[] => {
		const i = obj(raw);
		const version = str(i.databaseVersion);
		const engine = version.startsWith('POSTGRES') ? 'postgres' : version.startsWith('MYSQL') ? 'mysql' : version.startsWith('SQLSERVER') ? 'sqlserver' : null;
		if (!engine) return [];
		const settings = obj(i.settings);
		const ip = obj(settings.ipConfiguration);
		const addresses = arr(i.ipAddresses).map(obj);
		const publicIp = str(addresses.find(a => a.type === 'PRIMARY')?.ipAddress);
		const iam = arr(settings.databaseFlags).some(f => /^cloudsql[._]iam_authentication$/.test(str(obj(f).name)) && str(obj(f).value) === 'on');
		const base = { key: `gcp:${str(i.connectionName)}`, name: str(i.name), engine, database: engine === 'postgres' ? 'postgres' : '', folder: project } as const;
		// The connector logs in with IAM (Postgres and MySQL). Without IAM login: the public address and a password.
		if (engine !== 'sqlserver' && (iam || !publicIp)) {
			const ipType = obj(ip.pscConfig).pscEnabled === true && !publicIp && !addresses.some(a => a.type === 'PRIVATE') ? 'PSC' : publicIp ? 'PUBLIC' : 'PRIVATE';
			return [{ ...base, user: '', auth: 'google-iam', cloud: { provider: 'gcp', instanceConnectionName: str(i.connectionName), ipType } }];
		}
		if (!publicIp) return [];
		return [{ ...base, user: engine === 'postgres' ? 'postgres' : engine === 'mysql' ? 'root' : 'sqlserver', host: publicIp, port: engine === 'postgres' ? 5432 : engine === 'mysql' ? 3306 : 1433, auth: 'password' }];
	});
}

/** Cloud Storage: one connection for the project's buckets, when it has any. */
async function gcpStorage(project: string): Promise<ImportCandidate[]> {
	const buckets = arr(await json<unknown[]>('gcloud', ['storage', 'buckets', 'list', `--project=${project}`, '--format=json(name)']));
	if (!buckets.length) return [];
	return [{ key: `gcp:${project}:gcs`, name: `Cloud Storage · ${project}`, engine: 'gcs', host: 'storage.googleapis.com', port: 443, database: project, user: '', auth: 'google-iam', folder: project, buckets: buckets.length }];
}

async function gcpAlloyDb(project: string): Promise<ImportCandidate[]> {
	const list = arr(await json<unknown[]>('gcloud', ['alloydb', 'instances', 'list', `--project=${project}`, '--format=json']));
	return list.flatMap((raw): ImportCandidate[] => {
		const i = obj(raw);
		const host = str(i.publicIpAddress) || str(i.ipAddress);
		if (!host) return [];
		// projects/p/locations/l/clusters/c/instances/i
		const parts = str(i.name).split('/');
		return [{ key: `gcp:${str(i.name)}`, name: `${parts[5] ?? ''}/${parts[7] ?? ''}`, engine: 'postgres', host, port: 5432, database: 'postgres', user: 'postgres', auth: 'password', folder: project }];
	});
}

async function gcpRedis(project: string): Promise<ImportCandidate[]> {
	const list = arr(await json<unknown[]>('gcloud', ['redis', 'instances', 'list', '--region=-', `--project=${project}`, '--format=json']));
	return list.map((raw): ImportCandidate => {
		const i = obj(raw);
		const tls = str(i.transitEncryptionMode) === 'SERVER_AUTHENTICATION';
		return {
			key: `gcp:${str(i.name)}`,
			name: str(i.name).split('/').pop() ?? '',
			engine: 'redis',
			host: str(i.host),
			port: Number(i.port) || 6379,
			database: '0',
			user: '',
			auth: i.authEnabled === true ? 'password' : 'none',
			folder: project,
			...(tls ? { params: { tls: 'true' } } : {}),
		};
	});
}

// ---- AWS ----

async function awsStatus(): Promise<CloudImportStatus> {
	const profiles = (await run('aws', ['configure', 'list-profiles'], STATUS_TIMEOUT_MS).catch(err => (err instanceof CliError && err.missing ? Promise.reject(err) : '')))
		.split('\n')
		.map(p => p.trim())
		.filter(Boolean);
	const fromEnv = !!process.env.AWS_PROFILE && profiles.includes(process.env.AWS_PROFILE) ? process.env.AWS_PROFILE : undefined;
	const defaultScope = fromEnv ?? (profiles.includes('default') ? 'default' : profiles[0]);
	if (!defaultScope && !process.env.AWS_ACCESS_KEY_ID) return { provider: 'aws', state: 'loggedOut', scopes: [], command: 'aws configure' };
	const scope = defaultScope ?? '';
	const who = await json<Json>('aws', ['sts', 'get-caller-identity', '--output', 'json', ...(scope ? ['--profile', scope] : [])], STATUS_TIMEOUT_MS).catch((err: Error) => err);
	const region = (await run('aws', ['configure', 'get', 'region', ...(scope ? ['--profile', scope] : [])], STATUS_TIMEOUT_MS).catch(() => '')).trim() || process.env.AWS_REGION || 'us-east-1';
	const scopes = profiles.length ? profiles.map(p => ({ id: p, label: p })) : [{ id: '', label: 'Environment' }];
	if (who instanceof Error)
		return { provider: 'aws', state: /sso|expired|token/i.test(who.message) ? 'loggedOut' : 'error', scopes, defaultScope: scope, defaultRegion: region, command: scope ? `aws sso login --profile ${scope}` : LOGIN.aws, message: who.message };
	return { provider: 'aws', state: 'ready', account: str(who.Arn).split(':').pop() || str(who.Account), scopes, defaultScope: scope, defaultRegion: region, regions: await awsRegions(scope, region) };
}

/** The regions this account has enabled; without the right to ask, only the profile's own. */
async function awsRegions(profile: string, fallback: string): Promise<string[]> {
	const out = await json<Json>('aws', ['ec2', 'describe-regions', '--output', 'json', '--region', fallback, ...(profile ? ['--profile', profile] : [])], STATUS_TIMEOUT_MS).catch((): Json => ({}));
	const names = arr(out.Regions)
		.map(r => str(obj(r).RegionName))
		.filter(Boolean)
		.sort();
	return names.length ? names : [fallback];
}

async function awsScan(profile: string, region: string): Promise<ImportCandidate[]> {
	const base = ['--output', 'json', '--region', region, ...(profile ? ['--profile', profile] : [])];
	const folder = `${profile || 'AWS'} · ${region}`;
	const [instances, clusters] = await Promise.all([json<Json>('aws', ['rds', 'describe-db-instances', ...base]), json<Json>('aws', ['rds', 'describe-db-clusters', ...base]).catch((): Json => ({}))]);
	const engineOf = (e: string): ImportCandidate['engine'] | null => (/postgres/.test(e) ? 'postgres' : /mysql|mariadb/.test(e) ? 'mysql' : /sqlserver/.test(e) ? 'sqlserver' : /oracle/.test(e) ? 'oracle' : e === 'docdb' ? 'documentdb' : null);
	const candidate = (id: string, engine: ImportCandidate['engine'], host: string, port: number, user: string, database: string, iam: boolean): ImportCandidate =>
		iam && (engine === 'postgres' || engine === 'mysql')
			? { key: `aws:${region}:${id}`, name: id, engine, database, user, auth: 'aws-iam', cloud: { provider: 'aws', host, port, region, ...(profile && profile !== 'default' ? { profile } : {}) }, folder }
			: { key: `aws:${region}:${id}`, name: id, engine, host, port, database, user, auth: 'password', folder, ...(engine === 'documentdb' ? { params: { tls: 'true', replicaSet: 'rs0', retryWrites: 'false' } } : {}) };
	const out: ImportCandidate[] = [];
	// Members of a cluster are reached through the cluster's endpoint: only the cluster is listed.
	const inCluster = new Set<string>();
	for (const raw of arr(clusters.DBClusters)) {
		const c = obj(raw);
		const engine = engineOf(str(c.Engine));
		if (!engine || !str(c.Endpoint)) continue;
		arr(c.DBClusterMembers).forEach(m => inCluster.add(str(obj(m).DBInstanceIdentifier)));
		out.push(candidate(str(c.DBClusterIdentifier), engine, str(c.Endpoint), Number(c.Port) || 0, str(c.MasterUsername), str(c.DatabaseName) || (engine === 'postgres' ? 'postgres' : ''), c.IAMDatabaseAuthenticationEnabled === true));
	}
	for (const raw of arr(instances.DBInstances)) {
		const i = obj(raw);
		const engine = engineOf(str(i.Engine));
		const endpoint = obj(i.Endpoint);
		if (!engine || inCluster.has(str(i.DBInstanceIdentifier)) || !str(endpoint.Address)) continue;
		out.push(candidate(str(i.DBInstanceIdentifier), engine, str(endpoint.Address), Number(endpoint.Port) || 0, str(i.MasterUsername), str(i.DBName) || (engine === 'postgres' ? 'postgres' : ''), i.IAMDatabaseAuthenticationEnabled === true));
	}
	// ElastiCache (Redis / Valkey): the primary endpoint of each replication group.
	const cache = await json<Json>('aws', ['elasticache', 'describe-replication-groups', ...base]).catch((): Json => ({}));
	for (const raw of arr(cache.ReplicationGroups)) {
		const g = obj(raw);
		const endpoint = obj(g.ConfigurationEndpoint).Address ? obj(g.ConfigurationEndpoint) : obj(obj(arr(g.NodeGroups)[0]).PrimaryEndpoint);
		if (!str(endpoint.Address)) continue;
		out.push({
			key: `aws:${region}:cache:${str(g.ReplicationGroupId)}`,
			name: str(g.ReplicationGroupId),
			engine: 'redis',
			host: str(endpoint.Address),
			port: Number(endpoint.Port) || 6379,
			database: '0',
			user: '',
			auth: g.AuthTokenEnabled === true ? 'password' : 'none',
			folder,
			...(g.TransitEncryptionEnabled === true ? { params: { tls: 'true' } } : {}),
		});
	}
	// Amazon MQ: RabbitMQ brokers, through their management console (HTTPS).
	const mq = await json<Json>('aws', ['mq', 'list-brokers', ...base]).catch((): Json => ({}));
	const rabbits = arr(mq.BrokerSummaries)
		.map(obj)
		.filter(b => str(b.EngineType).toUpperCase() === 'RABBITMQ');
	const described = await eachLimit(rabbits, b => json<Json>('aws', ['mq', 'describe-broker', '--broker-id', str(b.BrokerId), ...base]).catch((): Json => ({})));
	for (const b of described) {
		const consoleUrl = str(obj(arr(b.BrokerInstances)[0]).ConsoleURL);
		const host = /^https?:\/\/([^/:]+)/.exec(consoleUrl)?.[1];
		if (!host) continue;
		out.push({ key: `aws:${region}:mq:${str(b.BrokerId)}`, name: str(b.BrokerName), engine: 'rabbitmq', host, port: 443, database: '', user: str(obj(arr(b.Users)[0]).Username), auth: 'password', folder });
	}
	// Kinesis Data Streams: one connection for the region's streams, when it has any.
	const streams = await json<Json>('aws', ['kinesis', 'list-streams', '--max-items', '1', ...base]).catch((): Json => ({}));
	if (arr(streams.StreamNames).length || arr(streams.StreamSummaries).length)
		out.push({
			key: `aws:${region}:kinesis`,
			name: `Kinesis · ${region}`,
			engine: 'kinesis',
			host: `kinesis.${region}.amazonaws.com`,
			port: 443,
			database: region,
			user: '',
			auth: 'aws-iam',
			folder,
			...(profile && profile !== 'default' ? { params: { profile } } : {}),
		});
	// Athena: one connection per region, when its data catalog has databases (the workgroup `primary` always exists).
	const athena = await json<Json>('aws', ['athena', 'list-databases', '--catalog-name', 'AwsDataCatalog', '--max-results', '50', ...base]).catch((): Json => ({}));
	const databases = arr(athena.DatabaseList).filter(d => str(obj(d).Name) !== 'default');
	if (databases.length)
		out.push({
			key: `aws:${region}:athena`,
			name: `Athena · ${region}`,
			engine: 'athena',
			host: `athena.${region}.amazonaws.com`,
			port: 443,
			database: region,
			user: '',
			auth: 'aws-iam',
			folder,
			...(profile && profile !== 'default' ? { params: { profile } } : {}),
		});
	return out.filter(c => c.port);
}

/** S3: one connection per profile (buckets are global), signed with the profile. */
async function awsS3(profile: string, region: string): Promise<ImportCandidate[]> {
	const list = await json<Json>('aws', ['s3api', 'list-buckets', '--output', 'json', ...(profile ? ['--profile', profile] : [])]);
	const count = arr(list.Buckets).length;
	if (!count) return [];
	return [
		{
			key: `aws:${profile}:s3`,
			name: `S3 · ${profile || 'AWS'}`,
			engine: 's3',
			host: `s3.${region}.amazonaws.com`,
			port: 443,
			database: region,
			user: '',
			auth: 'aws-iam',
			folder: profile || 'AWS',
			buckets: count,
			...(profile && profile !== 'default' ? { params: { profile } } : {}),
		},
	];
}

// ---- Azure ----

async function azureStatus(): Promise<CloudImportStatus> {
	const account = await json<Json>('az', ['account', 'show', '--output', 'json'], STATUS_TIMEOUT_MS).catch((err: Error) => err);
	if (account instanceof CliError && account.missing) throw account;
	if (account instanceof Error) return { provider: 'azure', state: 'loggedOut', scopes: [], command: LOGIN.azure };
	const list = arr(await json<unknown[]>('az', ['account', 'list', '--output', 'json'], STATUS_TIMEOUT_MS).catch(() => []));
	const scopes = list
		.map(obj)
		.filter(s => s.state === 'Enabled')
		.map(s => ({ id: str(s.id), label: str(s.name) || str(s.id) }));
	return { provider: 'azure', state: 'ready', account: str(obj(account.user).name), scopes, defaultScope: str(account.id) };
}

async function azureScan(subscription: string, subscriptionName: string): Promise<ImportCandidate[]> {
	const sub = ['--subscription', subscription, '--output', 'json'];
	const folderOf = (x: Json): string => `${subscriptionName} · ${str(x.resourceGroup) || str(x.location)}`;
	const flexible = async (kind: 'postgres' | 'mysql'): Promise<ImportCandidate[]> =>
		arr(await json<unknown[]>('az', [kind, 'flexible-server', 'list', ...sub])).flatMap((raw): ImportCandidate[] => {
			const s = obj(raw);
			const host = str(s.fullyQualifiedDomainName);
			if (!host) return [];
			const entra = str(obj(s.authConfig).activeDirectoryAuth) === 'Enabled';
			const port = kind === 'postgres' ? 5432 : 3306;
			const base = { key: `azure:${str(s.id)}`, name: str(s.name), engine: kind, database: kind === 'postgres' ? 'postgres' : '', folder: folderOf(s) } as const;
			return [entra ? { ...base, user: '', auth: 'entra-id', cloud: { provider: 'azure', host, port } } : { ...base, host, port, user: str(s.administratorLogin), auth: 'password' }];
		});
	const sql = async (): Promise<ImportCandidate[]> => {
		const servers = arr(await json<unknown[]>('az', ['sql', 'server', 'list', ...sub]))
			.map(obj)
			.slice(0, 30);
		const lists = await eachLimit(servers, async s => {
			const dbs = arr(await json<unknown[]>('az', ['sql', 'db', 'list', '--server', str(s.name), '--resource-group', str(s.resourceGroup), ...sub]).catch(() => []))
				.map(d => str(obj(d).name))
				.filter(n => n && n !== 'master');
			const host = str(s.fullyQualifiedDomainName);
			const entra = !!obj(s.administrators).login || obj(s.administrators).azureAdOnlyAuthentication === true;
			return dbs.map((db): ImportCandidate => {
				const base = { key: `azure:${str(s.id)}/${db}`, name: `${str(s.name)} · ${db}`, engine: 'sqlserver' as const, database: db, folder: folderOf(s) };
				return entra ? { ...base, user: '', auth: 'entra-id', cloud: { provider: 'azure', host, port: 1433 } } : { ...base, host, port: 1433, user: str(s.administratorLogin), auth: 'password', params: { encrypt: 'true' } };
			});
		});
		return lists.flat();
	};
	const cosmosMongo = async (): Promise<ImportCandidate[]> =>
		arr(await json<unknown[]>('az', ['cosmosdb', 'list', ...sub]))
			.map(obj)
			.filter(a => str(a.kind) === 'MongoDB')
			.map(a => ({
				key: `azure:${str(a.id)}`,
				name: str(a.name),
				engine: 'mongodb' as const,
				host: `${str(a.name)}.mongo.cosmos.azure.com`,
				port: 10255,
				database: '',
				user: str(a.name),
				auth: 'password',
				folder: folderOf(a),
				params: { tls: 'true', replicaSet: 'globaldb', retryWrites: 'false' },
			}));
	const redis = async (): Promise<ImportCandidate[]> =>
		arr(await json<unknown[]>('az', ['redis', 'list', ...sub]))
			.map(obj)
			.filter(r => str(r.hostName))
			.map(r => ({ key: `azure:${str(r.id)}`, name: str(r.name), engine: 'redis' as const, host: str(r.hostName), port: Number(r.sslPort) || 6380, database: '0', user: '', auth: 'password', folder: folderOf(r), params: { tls: 'true' } }));
	// Storage accounts: Blob Storage with the signed-in Entra account (in the subscription's directory).
	const storage = async (): Promise<ImportCandidate[]> => {
		const [accounts, info] = await Promise.all([json<unknown[]>('az', ['storage', 'account', 'list', ...sub]), json<Json>('az', ['account', 'show', ...sub]).catch((): Json => ({}))]);
		const tenantId = str(info.tenantId);
		return arr(accounts)
			.map(obj)
			.filter(a => str(obj(a.primaryEndpoints).blob))
			.map(a => ({
				key: `azure:${str(a.id)}`,
				name: str(a.name),
				engine: 'azureblob' as const,
				host: `${str(a.name)}.blob.core.windows.net`,
				port: 443,
				database: str(a.name),
				user: '',
				auth: 'entra-id',
				folder: folderOf(a),
				...(tenantId ? { params: { tenantId } } : {}),
			}));
	};
	// The first list shows whether the subscription can be read at all; the others are left out quietly.
	const [postgres, ...rest] = await Promise.all([flexible('postgres'), quiet(flexible('mysql')), quiet(sql()), quiet(cosmosMongo()), quiet(redis()), quiet(storage())]);
	return [...postgres, ...rest.flat()];
}

// ---- entry points ----

export async function cloudStatus(provider: CloudImportProvider): Promise<CloudImportStatus> {
	try {
		return provider === 'gcp' ? await gcpStatus() : provider === 'aws' ? await awsStatus() : await azureStatus();
	} catch (err) {
		if (err instanceof CliError && err.missing) return { provider, state: 'missing', scopes: [], command: BINARY[provider] };
		return { provider, state: 'error', scopes: [], command: LOGIN[provider], message: err instanceof Error ? err.message : String(err) };
	}
}

const PROVIDER_LABELS: Record<CloudImportProvider, string> = { gcp: 'Google Cloud', aws: 'AWS', azure: 'Azure' };

export async function cloudScan(request: CloudScanRequest, scopeLabels: Map<string, string>): Promise<ImportSource> {
	const started = Date.now();
	const scopes = request.scopes.slice(0, CLOUD_SCAN_MAX_SCOPES);
	let failed = 0;
	let firstError = '';
	// AWS: one search per region; "all regions" asks the account which ones it has enabled.
	const regions = request.provider !== 'aws' ? [''] : request.region === ALL_REGIONS ? await awsRegions(scopes[0] ?? '', 'us-east-1') : [request.region || 'us-east-1'];
	const jobs = scopes.flatMap(scope => regions.map(region => ({ scope, region })));
	const lists = await eachLimit(jobs, async ({ scope, region }) => {
		try {
			if (request.provider === 'gcp') return await gcpProject(scope);
			if (request.provider === 'aws') return await awsScan(scope, region);
			return await azureScan(scope, scopeLabels.get(scope) ?? scope);
		} catch (err) {
			failed++;
			firstError ||= err instanceof Error ? err.message : String(err);
			return [];
		}
	});
	// S3 is global: once per profile, not per region.
	const s3 = request.provider === 'aws' ? await eachLimit(scopes, scope => quiet(awsS3(scope, regions.length === 1 && regions[0] ? regions[0] : 'us-east-1'))) : [];
	const candidates = [...lists.flat(), ...s3.flat()];
	log.info(`Cloud import: ${request.provider}, ${scopes.length} scope(s), ${candidates.length} databases, ${failed} failed, ${Date.now() - started} ms`);
	// Nothing found and every scope failed: say why instead of an empty list.
	if (!candidates.length && failed === jobs.length && firstError) throw new Error(firstError);
	const where = scopes.length === 1 ? (scopeLabels.get(scopes[0]) ?? scopes[0]) : `${scopes.length}`;
	return {
		tool: 'cloud',
		label: scopes.length === 1 && scopes[0] ? `${PROVIDER_LABELS[request.provider]} · ${scopeLabels.get(scopes[0]) ?? scopes[0]}` : PROVIDER_LABELS[request.provider],
		path: request.provider === 'aws' ? `${where} · ${request.region === ALL_REGIONS ? `${regions.length} regions` : (request.region ?? '')}` : where,
		candidates,
		skipped: 0,
	};
}
