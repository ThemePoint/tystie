// Couchbase publishes no prebuilt addon for Electron, but its Node build is N-API (ABI-stable across
// Node and Electron) with BoringSSL built in, which is what Electron needs. The loader takes a build
// in couchbase/build/Release before any other, so the platform's N-API build is copied there.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
let pkgDir;
try {
	pkgDir = dirname(require.resolve(`@couchbase/couchbase-${process.platform}-${process.arch}-napi/package.json`));
} catch {
	console.log('couchbase-electron: no prebuilt addon for this platform, skipped');
	process.exit(0);
}
const addon = readdirSync(pkgDir).find(f => f.endsWith('.node'));
const couchbase = dirname(require.resolve('couchbase/package.json'));
if (!addon || !existsSync(couchbase)) process.exit(0);
const target = join(couchbase, 'build', 'Release');
mkdirSync(target, { recursive: true });
copyFileSync(join(pkgDir, addon), join(target, addon));
console.log(`couchbase-electron: ${addon} → couchbase/build/Release`);
