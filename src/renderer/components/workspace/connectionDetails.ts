/** "PostgreSQL 17.2 (Debian 17.2-1.pgdg120+1) on aarch64-unknown-linux-gnu, …" → "17.2": the bar shows only the number. */
export function shortVersion(version: string | null | undefined): string {
	if (!version) return '';
	const number = /\b(\d+\.\d+(?:\.\d+)?)/.exec(version);
	return number ? number[1] : version.split(/[\s(,]/)[0].slice(0, 24);
}
