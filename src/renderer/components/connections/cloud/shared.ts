import { HOSTNAME_PATTERN, type ServerPlatform } from '../../../../shared/platforms';
import type { FieldErrors } from '../formContext';

type Translate = (key: string) => string;

/** Validation for providers that are addressed by host name + port (port empty = platform default). */
export function validateHostPort(host: string, port: string, t: Translate): FieldErrors {
	const e: FieldErrors = {};
	if (!host.trim()) e.host = t('connectionDialog.required');
	else if (!HOSTNAME_PATTERN.test(host.trim())) e.host = t('connectionDialog.invalidHost');
	if (port.trim()) {
		const n = Number(port);
		if (!Number.isInteger(n) || n < 1 || n > 65535) e.port = t('connectionDialog.invalidPort');
	}
	return e;
}

export const portOrDefault = (port: string, platform: ServerPlatform): number => (port.trim() ? Number(port) : platform.defaultPort);
