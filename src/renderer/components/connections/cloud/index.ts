import type { Component } from 'vue';
import type { CloudProviderId, CloudTarget, ServerPlatform } from '../../../../shared/platforms';
import type { FieldErrors } from '../formContext';
import { awsForm } from './aws';
import { azureForm } from './azure';
import { gcpForm } from './gcp';

type Translate = (key: string) => string;

/**
 * The form side of a cloud provider: its own fields (a component that reads `form.cloud[id]`
 * through useConnectionForm), their initial state, validation and conversion into the stored target.
 * Database and user are shared fields of the form, so providers only add what is special to them.
 */
// Method syntax on purpose: it lets CLOUD_FORMS check every entry against CloudProviderForm<unknown>.
export interface CloudProviderForm<State> {
	component: Component;
	initial(): State;
	validate(state: State, t: Translate, platform: ServerPlatform): FieldErrors;
	toTarget(state: State, platform: ServerPlatform): CloudTarget;
	/** Form state for an existing target (editing). */
	fromTarget(target: CloudTarget): State;
}

/** One entry per provider in shared/platforms/cloud.ts. */
export const CLOUD_FORMS = {
	gcp: gcpForm,
	aws: awsForm,
	azure: azureForm,
} satisfies Record<CloudProviderId, CloudProviderForm<unknown>>;

export type CloudFormStates = { [K in CloudProviderId]: ReturnType<(typeof CLOUD_FORMS)[K]['initial']> };

export const initialCloudStates = (): CloudFormStates => Object.fromEntries(Object.entries(CLOUD_FORMS).map(([id, f]) => [id, f.initial()])) as CloudFormStates;

/** Untyped access for code that handles whichever provider is selected. */
export const cloudFormOf = (id: CloudProviderId): CloudProviderForm<unknown> => CLOUD_FORMS[id] as CloudProviderForm<unknown>;
