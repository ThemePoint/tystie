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
function copyRuntimeModules(buildPath: string, platform: string, arch: string): void {
	// Native addons come from node_modules as npm installed them, i.e. for this machine. A package for
	// another system (`--platform=win32` on a Mac) would carry the wrong DuckDB and Couchbase binaries:
	// build each system on that system (or a CI runner of it) after `npm ci` there.
	if (platform !== process.platform || arch !== process.arch)
		console.warn(`[forge] packaging for ${platform}/${arch} on ${process.platform}/${process.arch}: native drivers (DuckDB, Couchbase, ssh2's crypto binding) are built for this machine and will not load there`);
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
		appCopyright: 'ThemePoint',
		// Windows: shown in the file properties and the task manager.
		win32metadata: { CompanyName: 'ThemePoint', ProductName: 'tystie', FileDescription: 'tystie' },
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
		packageAfterCopy: async (_config, buildPath, _electronVersion, platform, arch) => copyRuntimeModules(buildPath, platform, arch),
	},
	// macOS: dmg and zip. Windows: Squirrel installer (Setup.exe, per user, no admin rights) and a zip.
	// Linux: deb, rpm and a zip to unpack anywhere. Each is built on its own system (see README).
	makers: [
		new MakerSquirrel({ name: 'tystie', authors: 'ThemePoint', description: 'Desktop-Tool zum Verbinden und Bearbeiten von Datenbanken', setupIcon: 'assets/icon.ico', setupExe: 'tystie-Setup.exe' }),
		new MakerZIP({}, ['darwin', 'win32', 'linux']),
		new MakerDMG({}, ['darwin']),
		new MakerDeb({ options: { name: 'tystie', productName: 'tystie', genericName: 'Database Client', maintainer: 'ThemePoint', icon: 'assets/icon.png', categories: ['Development'], section: 'database' } }),
		new MakerRpm({ options: { name: 'tystie', productName: 'tystie', genericName: 'Database Client', icon: 'assets/icon.png', categories: ['Development'], license: 'Proprietary' } }),
	],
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
