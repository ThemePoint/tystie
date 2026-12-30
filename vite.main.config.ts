import { defineConfig } from 'vite';

/**
 * Database drivers that are loaded at runtime instead of bundled: DuckDB is a native addon, and
 * oracledb resolves optional binaries dynamically; ssh2 loads an optional native crypto binding.
 * @azure/service-bus: its AMQP library (rhea) breaks when bundled (methods lose their `this`).
 * hazelcast-client and apache-ignite-client: CommonJS with circular requires, and the drivers reach into
 * their internals (serialization, cache ids).
 * forge.config.ts copies them (with their dependencies) into the packaged app.
 */
export const RUNTIME_MODULES = ['@duckdb/node-api', 'oracledb', 'mongodb', 'cassandra-driver', 'couchbase', 'bullmq', 'ioredis', 'ssh2', '@azure/service-bus', 'hazelcast-client', 'apache-ignite-client'];

// https://vitejs.dev/config
export default defineConfig({
	build: { rollupOptions: { external: RUNTIME_MODULES } },
});
