import type { CliTool } from '../../shared/cliTools';
import { getConfig } from '../storage/configStore';
import { cliEnv, commandOf } from './cliTools';

/**
 * Apps started from the Finder (or the Start menu, a desktop launcher) get a minimal PATH. kubectl, the AWS
 * CLI with session-manager-plugin and gcloud (also called by the GKE auth plugin) usually live in Homebrew,
 * /usr/local or the Google Cloud SDK, on Windows in Program Files, winget's or scoop's folders, on Linux in
 * /usr/bin, /snap/bin or Linuxbrew. The folders per system are in cliTools (extraDirs). Paths set in
 * Settings → Tools come first.
 */
const toolPaths = () => getConfig().preferences.toolPaths ?? {};

export const toolEnv = (): NodeJS.ProcessEnv => cliEnv(toolPaths());

/** The program to start for a tool: the path set in the settings, else the one found, else its name. */
export const toolCommand = (tool: CliTool): string => commandOf(tool, toolPaths());
