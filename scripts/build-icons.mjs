// Renders the app icon (assets/logo.svg on a dark #12151A macOS-style tile) to assets/icon.png (1024 px),
// assets/icon.icns (macOS) and assets/icon.ico (Windows). Needs Google Chrome (headless) and, for
// the .icns, macOS's iconutil. Run after changing the logo: node scripts/build-icons.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const logo = readFileSync(join(root, 'assets', 'logo.svg'), 'utf8').replace(/<\?xml[^>]*>/, '');
const work = join(tmpdir(), `tystie-icons-${process.pid}`);
mkdirSync(work, { recursive: true });

/** Apple's grid: an 824 px tile with rounded corners in a 1024 px canvas, room for the shadow. */
function render(size, file) {
	const html = `<!doctype html><html><body style="margin:0;background:transparent">
<div style="position:absolute;left:${size * 0.0977}px;top:${size * 0.0977}px;width:${size * 0.8047}px;height:${size * 0.8047}px;border-radius:${size * 0.1797}px;
background:#12151a;box-shadow:0 ${size * 0.0098}px ${size * 0.0195}px rgba(0,0,0,.28),inset 0 0 0 ${Math.max(1, size * 0.001)}px rgba(255,255,255,.08);display:grid;place-items:center">
<div style="width:${size * 0.62}px;height:${size * 0.62}px">${logo.replace(/width="128" height="128"/, 'width="100%" height="100%"')}</div></div></body></html>`;
	const page = join(work, `icon-${size}.html`);
	writeFileSync(page, html);
	execFileSync(chrome, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--default-background-color=00000000', `--window-size=${size},${size}`, `--screenshot=${file}`, `file://${page}`], {
		stdio: 'ignore',
	});
}

render(1024, join(root, 'assets', 'icon.png'));

// macOS: an iconset of every size iconutil wants.
const iconset = join(work, 'icon.iconset');
mkdirSync(iconset);
for (const size of [16, 32, 128, 256, 512]) {
	render(size, join(iconset, `icon_${size}x${size}.png`));
	render(size * 2, join(iconset, `icon_${size}x${size}@2x.png`));
}
if (process.platform === 'darwin') execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(root, 'assets', 'icon.icns')]);

// Windows: an .ico holding PNGs (256, 64, 48, 32, 16).
const sizes = [256, 64, 48, 32, 16];
const pngs = sizes.map(size => {
	const file = join(work, `ico-${size}.png`);
	render(size, file);
	return readFileSync(file);
});
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((size, i) => {
	const at = 6 + 16 * i;
	header.writeUInt8(size >= 256 ? 0 : size, at);
	header.writeUInt8(size >= 256 ? 0 : size, at + 1);
	header.writeUInt16LE(1, at + 4);
	header.writeUInt16LE(32, at + 6);
	header.writeUInt32LE(pngs[i].length, at + 8);
	header.writeUInt32LE(offset, at + 12);
	offset += pngs[i].length;
});
writeFileSync(join(root, 'assets', 'icon.ico'), Buffer.concat([header, ...pngs]));
rmSync(work, { recursive: true, force: true });
console.log('assets/icon.png, icon.icns, icon.ico');
