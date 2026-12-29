import { ref } from 'vue';
import type { CategoryColor, Connection, EnvironmentDef, EnvironmentInput } from '../../shared/ipc';
import { DEFAULT_ENVIRONMENTS, ENVIRONMENTS } from '../../shared/ipc';
import i18n from '../i18n';
import { showToast } from './useToast';
import { cleanError } from '../components/query/useStatementRunner';

/** The account's environments (from the vault); module-level, so plain functions can ask too. */
export const environments = ref<EnvironmentDef[]>([]);

export const loadEnvironments = async (): Promise<void> => {
	environments.value = await window.api.environments.list();
};
export const resetEnvironments = (): void => {
	environments.value = [];
};

export const environmentById = (id: string | undefined | null): EnvironmentDef | undefined => (id ? environments.value.find(e => e.id === id) : undefined);

const builtIn = (id: string): boolean => (ENVIRONMENTS as readonly string[]).includes(id);
const t = (key: string): string => i18n.global.t(key);

/** Shown name: the own one, or the translated default of a built-in environment. */
export const environmentName = (e: EnvironmentDef): string => e.name || (builtIn(e.id) ? t(`environment.${e.id}`) : e.id);
/** Compact label for the tree. */
export const environmentShort = (e: EnvironmentDef): string => e.short || (!e.name && builtIn(e.id) ? t(`environment.short.${e.id}`) : environmentName(e).slice(0, 4).toLowerCase());

/** Asks before writes. Before the list is loaded the default for the id applies. */
export function isProtected(connection: Pick<Connection, 'environment'> | null | undefined): boolean {
	const id = connection?.environment;
	if (!id) return false;
	const e = environmentById(id) ?? DEFAULT_ENVIRONMENTS.find(d => d.id === id);
	return e?.confirm === true;
}

/** Colour of the frame around a connection's views, or null without one. */
export function frameColor(connection: Pick<Connection, 'environment'> | null | undefined): CategoryColor | null {
	const e = environmentById(connection?.environment);
	return e?.frame ? e.color : null;
}

/** Takes main's list; a failed save is shown instead of silently leaving the old values. */
async function apply(next: Promise<EnvironmentDef[]>): Promise<void> {
	try {
		environments.value = await next;
	} catch (err) {
		showToast(cleanError(err), 'error', 5000);
		await loadEnvironments().catch(() => undefined);
	}
}

export function useEnvironments() {
	return {
		environments,
		createEnvironment: (input: EnvironmentInput): Promise<void> => apply(window.api.environments.create(input)),
		updateEnvironment: (id: string, patch: Partial<EnvironmentInput>): Promise<void> => apply(window.api.environments.update(id, patch)),
		reorderEnvironments: (ids: string[]): Promise<void> => apply(window.api.environments.reorder([...ids])),
	};
}
