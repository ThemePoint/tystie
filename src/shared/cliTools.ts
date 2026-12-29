import type { CloudImportProvider } from './importers';

/**
 * Command line tools of the cloud and tunnel features (kubectl port-forward, AWS SSM, Google IAP, the
 * cloud import). tystie never installs them. Main finds them like the backup tools (see main/cloud/cliTools)
 * and a path set in Settings → Tools (preference `toolPaths`, kept per device) takes precedence.
 */

export const CLI_TOOLS_IPC = {
	LIST: 'cliTools:list',
	PICK: 'cliTools:pick',
} as const;

export const CLI_TOOLS = ['kubectl', 'aws', 'session-manager-plugin', 'gcloud', 'az'] as const;
export type CliTool = (typeof CLI_TOOLS)[number];

export const isCliTool = (value: unknown): value is CliTool => (CLI_TOOLS as readonly unknown[]).includes(value);

/** How to get a tool (Homebrew on macOS), alternatives. */
export const CLI_INSTALL_HINTS: Record<CliTool, string[]> = {
	kubectl: ['brew install kubectl'],
	aws: ['brew install awscli'],
	'session-manager-plugin': ['brew install --cask session-manager-plugin'],
	gcloud: ['brew install --cask google-cloud-sdk'],
	az: ['brew install azure-cli'],
};

/** A tool as it will be used (for the settings and the marks in the forms). */
export interface CliToolInfo {
	tool: CliTool;
	/** The program that will run; null: none found. */
	path: string | null;
	/** What the tool says about its version, e.g. `Client Version: v1.31.2` or `aws-cli/2.17.0`. */
	version: string | null;
	source: 'custom' | 'found' | null;
	/** The custom path is set but unusable; then a found one is used (i18n `backup.settings.reasons`). */
	customError?: 'notAbsolute' | 'notFound' | 'noVersion';
	/** Other copies found (for the settings). */
	others: string[];
}

/** Tools a tunnel kind needs to open. */
export const PROXY_TOOLS: Partial<Record<string, CliTool[]>> = {
	kubectl: ['kubectl'],
	ssm: ['aws', 'session-manager-plugin'],
	iap: ['gcloud'],
};

/** The CLI the cloud import asks; nothing there works without it. */
export const IMPORT_TOOLS: Record<CloudImportProvider, CliTool> = { gcp: 'gcloud', aws: 'aws', azure: 'az' };

/**
 * The message main throws when a tool is missing. English like main's other errors. It names the tool,
 * the install command and the settings, and `missingToolIn` finds the tool in it again (for the link to
 * the settings).
 */
export function missingToolMessage(tool: CliTool): string {
	return `${tool} is not installed or was not found. Install it with ${CLI_INSTALL_HINTS[tool].join(' or ')}, or set its path in Settings → Tools.`;
}

const MISSING = /\b([a-z-]+) is not installed or was not found\b/;

/** The tool a missing-tool message (see missingToolMessage) is about. */
export function missingToolIn(message: string | null | undefined): CliTool | null {
	const tool = MISSING.exec(message ?? '')?.[1];
	return isCliTool(tool) ? tool : null;
}
