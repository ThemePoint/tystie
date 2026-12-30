<div align="center">
  <img src="assets/icon.png" alt="tystie logo" width="96" height="96" />
  <h1>tystie</h1>
  <p>
    <strong>Databases, queues, search and object storage in one desktop app.</strong>
  </p>
  <p>
    <img src="https://img.shields.io/badge/status-in%20development-F14748" alt="Status: in development" />
    <img src="https://img.shields.io/badge/version-0.1.0-12151A" alt="Version 0.1.0" />
    <img src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-555?logo=electron&logoColor=white" alt="macOS, Windows and Linux" />
    <img src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white" alt="Electron 45" />
    <img src="https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white" alt="Vue 3" />
    <img src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6" />
  </p>
  <p>
    <a href="#supported-platforms">Platforms</a> ·
    <a href="#highlights">Highlights</a> ·
    <a href="#macos-windows-and-linux">macOS, Windows &amp; Linux</a> ·
    <a href="#accounts--security">Accounts &amp; Security</a> ·
    <a href="#building-from-source">Build from Source</a>
  </p>
</div>

> [!NOTE]
> tystie is in active development. Features, the storage format and the UI can still change between
> versions, and there are no signed releases yet.

<!-- Screenshot: add docs/screenshot.png and uncomment
<p align="center">
  <img src="docs/screenshot.png" alt="tystie with the explorer, a SQL console and the results grid" width="100%" />
</p>
-->

## Supported Platforms

82 platforms in ten groups. Compatible products (TimescaleDB, Neon, TiDB, Valkey, ScyllaDB, QuestDB, Materialize, StarRocks, Redpanda …) use the
driver of the database they build on and get its features. Where a product adds its own (QuestDB's partitions and WAL, CrateDB's shards,
Materialize's sources and clusters, StarRocks' loads, Vitess' shards, Redpanda's cluster health), the connection's overview shows it too.

| Group                       | Platforms                                                                                                                                                                                            | Capabilities                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Relational**              | PostgreSQL, TimescaleDB, YugabyteDB, AlloyDB, Neon, Supabase, ParadeDB, MySQL, TiDB, PlanetScale, SingleStore, Vitess, SQL Server, Oracle, SQLite, Turso / libSQL, CockroachDB, Google Cloud Spanner | SQL console, inline editing with change preview, FK navigation, ER diagrams, execution plans, table designer, sessions and performance                |
| **Analytics**               | DuckDB, MotherDuck, ClickHouse, StarRocks, Apache Doris, CrateDB, Materialize, RisingWave, Snowflake, BigQuery, Databricks SQL, Trino, Presto, Amazon Athena, Redshift, Greenplum                    | SQL console, schema browser, result export, charts                                                                                                    |
| **Document**                | MongoDB, Amazon DocumentDB, Couchbase, Azure Cosmos DB, Google Cloud Firestore, Apache CouchDB                                                                                                       | Shell-style console (mongosh, Cosmos SQL, Firestore queries), document tree and editor                                                                |
| **Graph**                   | Neo4j, Memgraph                                                                                                                                                                                      | Cypher console with graph and JSON views, label browser                                                                                               |
| **Key-value & wide column** | Redis, Valkey, Dragonfly, DynamoDB, Cassandra, ScyllaDB, Hazelcast, Apache Ignite, Google Cloud Bigtable                                                                                             | Key browser with value decoder and TTLs, command console, CQL, PartiQL and grid SQL, Bigtable row browser                                             |
| **Queues & streaming**      | BullMQ, RabbitMQ, Apache Kafka, Redpanda, Confluent Cloud, Azure Event Hubs, NATS, Amazon SQS, Google Cloud Pub/Sub, Azure Service Bus, Amazon Kinesis Data Streams                                  | Dashboards, message browser, publishing, jobs, consumer groups, streams                                                                               |
| **Search**                  | OpenSearch, Elasticsearch, Meilisearch, Typesense, Apache Solr                                                                                                                                       | Query DSL and REST consoles, search and facets, index settings, cluster overview                                                                      |
| **Vector**                  | Qdrant, Weaviate, Milvus, Chroma (and pgvector in PostgreSQL)                                                                                                                                        | Collection browser with SQL-like filters, similarity search and REST consoles, vectors shown compactly and copied as JSON arrays, collection overview |
| **Time series**             | InfluxDB, Prometheus, Grafana Loki, QuestDB                                                                                                                                                          | Flux, InfluxQL, SQL, PromQL and LogQL with a time range bar, charts and a log view                                                                    |
| **Object storage**          | Amazon S3, MinIO, Google Cloud Storage, Azure Blob Storage                                                                                                                                           | Bucket and prefix browser, object preview, upload and download                                                                                        |

## Highlights

- **Cloud without detours:** Google Cloud SQL (IAM, Data API, private instances through a Cloud SQL Proxy in GKE), AWS RDS and Aurora (IAM tokens) and Microsoft Azure (Entra ID). Instances can be discovered straight from your cloud accounts.
- **SSH tunnels** with password, key file or SSH agent, with host keys checked against `known_hosts`.
- **Import connections** from DataGrip and other JetBrains IDEs, DBeaver, pgAdmin, a list of URLs or a tystie export, also by drag and drop.
- **Safe writes:** production connections ask before writing statements, `UPDATE` and `DELETE` without `WHERE` need confirmation, and dropping a table on production means typing its name.
- **Copilot (optional):** an AI assistant for Anthropic, OpenAI, OpenRouter, Gemini or a custom endpoint, with your own API key. It only reads and never writes to a database.
- **Views:** dashboards of charts and numbers from read-only queries, across connections, with variables and auto refresh.
- **Backup and restore** for PostgreSQL, MySQL / MariaDB and MongoDB with their own dump tools.
- **Everyday tools:** schema compare, snippets, workspaces, data import from CSV, JSON and Excel, export to CSV, TSV, JSON, Excel, SQL, Markdown and XML, and a command palette (`⌘K`).
- **English and German** UI.

## macOS, Windows and Linux

tystie is one app for all three systems, with installers for each:

| System  | Installers             | Notes                                                 |
| ------- | ---------------------- | ----------------------------------------------------- |
| macOS   | `.dmg`, `.zip`         | Native title bar with traffic lights, Touch ID unlock |
| Windows | Setup `.exe`, `.zip`   | Installs per user, no admin rights needed             |
| Linux   | `.deb`, `.rpm`, `.zip` | Debian, Ubuntu, Fedora, RHEL and others               |

Shortcuts adapt to the system: `⇧⌘↩` on macOS becomes `Ctrl+Shift+Enter` on Windows and Linux.
tystie is developed on macOS. Windows and Linux builds are prepared but not yet tested on real
machines (see [Building for macOS, Windows and Linux](#building-for-macos-windows-and-linux)).

## Accounts & Security

You can create several local accounts on one device, for example one for work and one for side projects.
Each account has its own master password and its own encrypted vault with connections, passwords, views
and snippets. You choose the account when unlocking and can add more from there.

Nothing leaves your machine except the connections themselves, cloud sign-ins and, if you turn it on,
the Copilot.

- The master password goes through scrypt (128 MiB) to a key that unwraps a random vault key. All data is encrypted with AES-256-GCM.
- The master password is never stored. The vault key only exists in memory while the vault is unlocked.
- Unlock with Touch ID on macOS, set up per account (the key is kept in the macOS keychain). Lock automatically when idle or on sleep.
- Deleting an account moves its vault to the trash. It can only be opened again with that master password.
- Hardened Electron fuses, a sandboxed renderer, and database access only in the main process.

## Building from Source

Requirements:

- Node.js (current LTS) and npm
- For cloud connections, depending on the provider: `gcloud`, AWS credentials or an Azure login, and `kubectl` for private Cloud SQL instances

```sh
npm install         # also prepares the Couchbase addon for Electron
npm start           # development mode with hot reload
npm run typecheck   # vue-tsc
npm run lint        # ESLint
npm run make        # installers: dmg and zip (macOS), Squirrel (Windows), deb and rpm (Linux)
```

### Building for macOS, Windows and Linux

tystie is developed and used on macOS. The code and the Forge config are prepared for Windows and
Linux, but those builds have not been run on real machines yet.

| System  | Command              | Output (in `out/make/`)                        | Build host needs                   |
| ------- | -------------------- | ---------------------------------------------- | ---------------------------------- |
| macOS   | `npm run make:mac`   | `.dmg`, `.zip`                                 | macOS                              |
| Windows | `npm run make:win`   | Squirrel `tystie-Setup.exe` (per user), `.zip` | Windows (Squirrel needs no extras) |
| Linux   | `npm run make:linux` | `.deb`, `.rpm`, `.zip`                         | `dpkg` + `fakeroot`, `rpmbuild`    |

Build each system on that system (or on a CI runner of it), after `npm ci` there. Native drivers
are installed for the machine npm runs on: DuckDB (`@duckdb/node-bindings-<os>-<arch>`), Couchbase
(`@couchbase/couchbase-<os>-<arch>-napi`, copied by `scripts/couchbase-electron.mjs`), ssh2's optional
crypto binding and cpu-features. A package for another system (`--platform=win32` on a Mac) builds,
but carries the Mac binaries, and Forge prints a warning. oracledb runs in thin mode (pure JS).

Platform-specific code lives in `src/main/platform.ts` (main process: process tree kill, `.cmd`
launching on Windows, `~` expansion) and `src/shared/platform.ts` / `src/renderer/platform.ts` /
`src/renderer/keys.ts` (renderer: shortcut labels, `data-platform` on `<html>`). UI texts write
shortcuts with the macOS glyphs (⇧⌘↩). On Windows and Linux they read `Ctrl+Shift+Enter`
(German `Strg+Umschalt+Eingabe`). Code uses `shortcut('Shift-Mod-Enter')`.

What differs per system:

- **Window:** macOS keeps the traffic lights in the app's title bar. Windows and Linux get the
  window buttons drawn by Electron over the right end of the bar (`titleBarOverlay`).
- **Menu:** macOS keeps Electron's default menu (app menu, ⌘Q). Windows and Linux get File, Edit,
  View and Window without a visible menu bar, for the shortcuts. Closing the last window quits there.
- **Touch ID** is macOS only. The option is not shown elsewhere.
- **Lock on sleep:** Linux has no screen lock event in Electron, only sleep.

Open points:

- Not yet run on real Windows and Linux machines: title bar overlay, menu shortcuts, Squirrel
  install and update, deb and rpm install, Wayland.
- Windows code signing, macOS Developer ID signing and notarization, auto-update.
- Windows Hello as a counterpart to Touch ID (not built, safeStorage uses DPAPI there).
- On Linux, safeStorage falls back to plain text without a keyring (`basic_text`). It is only
  used for Touch ID today, so nothing depends on it.
- Squirrel `iconUrl` (icon in "Apps & features") needs a public URL.
- External tools (kubectl, gcloud, aws, az, pg_dump …): search paths and install hints for Windows
  and Linux.

### Test databases

[`dev/databases`](dev/databases/README.md) has a Docker Compose setup with sample data for every
engine that runs locally:

```sh
cd dev/databases
./db.sh up postgres redis   # start individual engines
./db.sh up all              # start all lightweight engines
./db.sh down                # stop everything
```

Then import `dev/databases/tystie-connections.json` in tystie, and all test connections are ready.

### Project layout

```
src/main/        Main process: drivers, cloud and SSH, encrypted storage, Copilot
src/preload/     window.api via contextBridge
src/renderer/    Vue UI
src/shared/      IPC types, platform registry, i18n (en, de)
dev/databases/   Docker setup with test data
```

New platforms are added in `src/shared/platforms/` (registry) and `src/main/drivers/` (driver). New
languages go in `src/shared/i18n/`, typed against `en.ts`.
