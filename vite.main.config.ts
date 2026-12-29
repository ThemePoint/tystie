import { defineConfig } from 'vite';

/**
 * Database drivers that are loaded at runtime instead of bundled: DuckDB is a native addon, and
 * oracledb resolves optional binaries dynamically; ssh2 loads an optional native crypto binding.
 * @azure/service-bus: its AMQP library (rhea) breaks when bundled (methods lose their `this`).
 * forge.config.ts copies them (with their dependencies) into the packaged app.
 */
export const RUNTIME_MODULES = ['@duckdb/node-api', 'oracledb', 'mongodb', 'cassandra-driver', 'couchbase', 'bullmq', 'ioredis', 'ssh2', '@azure/service-bus'];

// https://vitejs.dev/config
export default defineConfig({
	build: { rollupOptions: { external: RUNTIME_MODULES } },
});
