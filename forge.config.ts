import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDMG } from '@electron-forge/maker-dmg';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { RUNTIME_MODULES } from './vite.main.config';

/**
 * Copies the drivers that Vite leaves unbundled (see vite.main.config.ts) into the package, with
 * their dependencies; optional ones only when installed (DuckDB's binding for this platform).
 */
function copyRuntimeModules(buildPath: string): void {
	const seen = new Set<string>();
	const copy = (name: string): void => {
		const from = join(__dirname, 'node_modules', name);
		if (seen.has(name) || !existsSync(from)) return;
		seen.add(name);
		// Couchbase ships its C++ sources (deps/, src/: ~70 MB); the app only needs the built addon.
		const sources = name === 'couchbase' ? [join(from, 'deps'), join(from, 'src')] : [];
		cpSync(from, join(buildPath, 'node_modules', name), { recursive: true, dereference: true, filter: path => !sources.some(dir => path === dir || path.startsWith(dir + sep)) });
		const pkg = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
		for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]) copy(dep);
	};
	RUNTIME_MODULES.forEach(copy);
}

const config: ForgeConfig = {
	packagerConfig: {
		asar: true,
		name: 'tystie',
		executableName: 'tystie',
		appBundleId: 'de.themepoint.tystie',
		// App icon (.icns on macOS, .ico on Windows; rendered by scripts/build-icons.mjs). The PNG goes
		// along as a resource: Windows and Linux windows use it in the task bar.
		icon: 'assets/icon',
		extraResource: ['assets/icon.png'],
		// Ad-hoc signing for local builds (see softphone/forge.config.ts for the full
		// reasoning): without it the bundle keeps Electron's original signature, which
		// no longer matches once fuses/asar modify it, and Gatekeeper reports "damaged".
		// Replace with Developer ID signing + notarization once there is a release pipeline.
		osxSign: { identity: '-', identityValidation: false, optionsForFile: () => ({ hardenedRuntime: false }) },
	},
	rebuildConfig: {},
	hooks: {
		packageAfterCopy: async (_config, buildPath) => copyRuntimeModules(buildPath),
	},
	makers: [new MakerSquirrel({ setupIcon: 'assets/icon.ico' }), new MakerZIP({}, ['darwin']), new MakerDMG({}, ['darwin']), new MakerRpm({}), new MakerDeb({})],
	plugins: [
		new AutoUnpackNativesPlugin({}),
		new VitePlugin({
			build: [
				{ entry: 'src/main/main.ts', config: 'vite.main.config.ts', target: 'main' },
				{ entry: 'src/preload/preload.ts', config: 'vite.preload.config.ts', target: 'preload' },
			],
			renderer: [{ name: 'main_window', config: 'vite.renderer.config.ts' }],
		}),
		// Fuses toggle Electron features at package time, before code signing.
		new FusesPlugin({
			version: FuseVersion.V1,
			[FuseV1Options.RunAsNode]: false,
			[FuseV1Options.EnableCookieEncryption]: true,
			[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
			[FuseV1Options.EnableNodeCliInspectArguments]: false,
			[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
			[FuseV1Options.OnlyLoadAppFromAsar]: true,
		}),
	],
};

export default config;
