import { createRequire } from 'node:module';
const req = createRequire(process.cwd() + '/package.json');
const { createServer } = await import(req.resolve('vite'));
const server = await createServer({ root: process.cwd(), configFile: false, logLevel: 'error', server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true },
	plugins: [{ name: 'stub-logger', enforce: 'pre', resolveId: id => (/(^|\/)logger$/.test(id) ? '\0logger' : null), load: id => (id === '\0logger' ? 'export default { info(){}, warn(){}, error(){}, debug(){} };' : null) }] });
process.on("uncaughtException", e => console.log("  UNCAUGHT (logged by the app)", e.code, e.message));
const { DRIVERS } = await server.ssrLoadModule('/src/main/drivers/index.ts');
const { readStructure } = await server.ssrLoadModule('/src/main/drivers/tableStructure.ts');
const { loadEdges } = await server.ssrLoadModule('/src/main/drivers/fkGraph.ts');
const { explainSql } = await server.ssrLoadModule('/src/renderer/components/query/plan.ts');
const only = process.argv[2];
const conn = (engine, port, extra = {}) => ({ id: 't-' + engine, name: engine, categoryId: 'c', engine, favorite: false, auth: 'password', database: '', user: '', host: '127.0.0.1', port, createdAt: 0, updatedAt: 0, ...extra });
const step = async (label, fn) => { try { const r = await fn(); console.log('  ok  ', label, r === undefined ? '' : typeof r === 'string' ? r : JSON.stringify(r).slice(0, 220)); return r; } catch (e) { console.log('  ERR ', label, String(e.message ?? e).slice(0, 220)); } };
async function sql(engine, c, ep, seed, table, schema) {
  console.log('==', engine);
  const s = await DRIVERS[engine].open(c, ep);
  console.log('  version', s.serverVersion);
  for (const q of seed) await step('seed ' + q.slice(0, 50), () => s.query(q).then(r => r.affected ?? r.rows.length));
  await step('query', async () => (await s.query('select 1 as one')).rows);
  await step('schemas', async () => (await s.listSchemas()).map(x => `${x.name}:${x.tables.map(t => t.name + (t.note ? `[${t.note} ${t.rowEstimate}r ${t.sizeBytes}b]` : '')).join(',')}`).join(' | '));
  await step('objects', async () => (await s.listObjects()).map(g => `${g.kind}:${g.items.length}`).join(' '));
  await step('tableInfo', async () => { const i = await s.tableInfo(schema, table); return `${i.columns.map(c => c.name)} pk=${i.primaryKey}`; });
  await step('tableDetails', async () => { const d = await s.tableDetails(schema, table); return `fk=${d.foreignKeys?.length} idx=${d.indexes?.length} ddl=${(d.ddl ?? '').slice(0, 60).replace(/\n/g, ' ')}`; });
  await step('columns', async () => Object.keys(await s.columnCatalog()).join(','));
  await step('diagram', async () => (await s.diagram(schema)).tables?.length);
  await step('structure (designer read)', async () => (await readStructure(s, engine, schema, table)).columns.length);
  await step('fk edges', async () => (await loadEdges(s, engine)).length);
  const plan = explainSql(engine, `select * from ${table}`, false);
  if (plan) await step('explain', async () => (await s.query(plan)).rows.length);
  if (s.transaction) await step('transaction', async () => { let n = 0; await s.transaction(async exec => { n += await exec(`update ${table} set id = id where id = ?`.replace('?', engine === 'libsql' ? '?1' : ['timescaledb', 'yugabytedb'].includes(engine) ? '$1' : '?'), [1]); }); return n; });
  if (s.bindsParams) await step('bound query', async () => (await s.query(engine === 'libsql' ? 'select ?1 as v' : ['timescaledb', 'yugabytedb'].includes(engine) ? 'select $1::int as v' : 'select ? as v', 10, { sql: engine === 'libsql' ? 'select ?1 as v' : ['timescaledb', 'yugabytedb'].includes(engine) ? 'select $1::int as v' : 'select ? as v', values: [42] })).rows);
  if (s.activity) await step('activity', async () => (await s.activity.sessions()).length + ' sessions');
  if (s.performance) await step('performance', async () => Object.keys(await s.performance.report({ sort: 'total' })).join(','));
  if (s.useSchema) await step('useSchema', () => s.useSchema(schema));
  await s.close();
  if (engine !== 'libsql') { const ro = await DRIVERS[engine].open({ ...c, readOnly: true }, ep); await step('read-only write refused by server', async () => { try { await ro.query(`insert into ${table} (id) values (999)`); return 'NOT refused (tystie blocks writes itself)'; } catch (e) { return 'refused: ' + e.message.slice(0, 80); } }); await ro.close(); }
}
async function kv(engine, port) {
  console.log('==', engine);
  const c = conn(engine, port, { auth: 'none' });
  const s = await DRIVERS[engine].open(c, { host: '127.0.0.1', port });
  console.log('  version', s.serverVersion);
  await step('set+get', async () => (await s.query('SET tystie:compat 1')).rows.concat((await s.query('GET tystie:compat')).rows));
  await step('schemas', async () => (await s.listSchemas()).slice(0, 2).map(x => `${x.name}:${x.tables.map(t => t.name).join(',')}`).join(' | '));
  await step('objects', async () => (await s.listObjects()).map(g => `${g.kind}:${g.items.map(i => i.name)}`).join(' '));
  await step('tableInfo', async () => JSON.stringify(await s.tableInfo('db0', 'tystie:*')).slice(0, 120));
  if (s.redis) { await s.query('HSET tystie:h a 1 b 2'); await step('browser keys', async () => JSON.stringify(await s.redis({ op: 'keys', db: 0, pattern: 'tystie:*', offset: 0, limit: 50, preview: true })).slice(0, 200)); await step('browser read hash', async () => JSON.stringify(await s.redis({ op: 'read', db: 0, key: 'tystie:h', offset: 0, limit: 50 })).slice(0, 200)); await s.query('DEL tystie:h'); }
  if (s.objectDefinition) await step('user definition', async () => JSON.stringify(await s.objectDefinition('user', 'default')).slice(0, 150));
  if (s.activity) await step('activity', async () => (await s.activity.sessions()).length + ' sessions');
  await step('del', async () => (await s.query('DEL tystie:compat')).rows);
  await s.close();
}
async function cql() {
  console.log('== scylladb');
  const c = conn('scylladb', 61042, { auth: 'none', params: { localDataCenter: 'datacenter1' } });
  const s = await DRIVERS.scylladb.open(c, { host: '127.0.0.1', port: 61042 });
  console.log('  version', s.serverVersion);
  await step('ddl', () => s.query("create keyspace if not exists tystie_compat with replication = {'class': 'NetworkTopologyStrategy', 'datacenter1': 1}").then(() => s.query('create table if not exists tystie_compat.t (id int primary key, v text)')).then(() => s.query("insert into tystie_compat.t (id, v) values (1, 'a')")));
  await step('query', async () => (await s.query('select * from tystie_compat.t')).rows);
  await step('schemas', async () => (await s.listSchemas()).map(x => `${x.name}:${x.tables.map(t => t.name).join(',')}`).join(' | '));
  await step('objects', async () => (await s.listObjects()).map(g => `${g.kind}:${g.items.length}`).join(' '));
  await step('tableDetails', async () => (await s.tableDetails('tystie_compat', 't')).ddl?.slice(0, 80));
  if (s.activity) await step('activity', async () => (await s.activity.sessions()).length + ' sessions');
  await step('drop', () => s.query('drop keyspace tystie_compat'));
  await s.close();
}
const run = name => !only || only.split(',').includes(name);
if (run('timescaledb')) await sql('timescaledb', conn('timescaledb', 61432, { user: 'postgres', database: 'postgres' }), { host: '127.0.0.1', port: 61432, user: 'postgres', password: 'test' }, [], 'devices', 'public');
if (run('yugabytedb')) await sql('yugabytedb', conn('yugabytedb', 61433, { user: 'yugabyte' }), { host: '127.0.0.1', port: 61433, user: 'yugabyte' }, ['drop table if exists readings', 'drop table if exists devices', 'create table devices (id int primary key, name text)', 'create table readings (id int primary key, device int references devices(id))', "insert into devices values (1, 'a')"], 'devices', 'public');
if (run('tidb')) await sql('tidb', conn('tidb', 61400, { user: 'root', database: 'test' }), { host: '127.0.0.1', port: 61400, user: 'root' }, ['drop table if exists readings', 'drop table if exists devices', 'create table devices (id int primary key, name text)', 'create table readings (id int primary key, device int, foreign key (device) references devices(id))', "insert into devices values (1, 'a')"], 'devices', 'test');
if (run('libsql')) await sql('libsql', conn('libsql', 61080, { auth: 'none', params: { tls: '0' } }), { host: '127.0.0.1', port: 61080 }, ['drop table if exists readings', 'drop table if exists devices', 'create table devices (id integer primary key, name text)', 'create table readings (id integer primary key, device int references devices(id))', "insert into devices values (1, 'a')"], 'devices', 'main');
if (run('valkey')) await kv('valkey', 61379);
if (run('dragonfly')) await kv('dragonfly', 61380);
if (run('scylladb')) await cql();
await server.close();
