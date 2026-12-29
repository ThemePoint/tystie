import os from 'node:os';
import path from 'node:path';

/**
 * Apps started from the Finder get a minimal PATH. kubectl, the AWS CLI with session-manager-plugin and
 * gcloud (also called by the GKE auth plugin) usually live in Homebrew, /usr/local or the Google Cloud SDK.
 */
export const toolEnv = (): NodeJS.ProcessEnv => {
	const home = os.homedir();
	const extra = [
		'/opt/homebrew/bin',
		'/usr/local/bin',
		path.join(home, 'google-cloud-sdk/bin'),
		'/opt/homebrew/share/google-cloud-sdk/bin',
		'/usr/local/share/google-cloud-sdk/bin',
		'/usr/local/sessionmanagerplugin/bin',
		path.join(home, '.local/bin'),
	];
	return { ...process.env, PATH: [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...extra].join(path.delimiter) };
};
