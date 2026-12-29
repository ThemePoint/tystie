import { GCP_INSTANCE_PATTERN, type GcpTarget } from '../../../../shared/platforms';
import GcpFields from './GcpFields.vue';
import type { CloudProviderForm } from '.';
import type { FieldErrors } from '../formContext';

export interface GcpFormState {
	instance: string;
	ipType: GcpTarget['ipType'];
	route: NonNullable<GcpTarget['route']>;
}

export const gcpForm: CloudProviderForm<GcpFormState> = {
	component: GcpFields,
	initial: () => ({ instance: '', ipType: 'PUBLIC', route: 'connector' }),
	validate: (s, t): FieldErrors => {
		const instance = s.instance.trim();
		if (!instance) return { instance: t('connectionDialog.required') };
		if (!GCP_INSTANCE_PATTERN.test(instance)) return { instance: t('connectionDialog.invalidInstance') };
		return {};
	},
	fromTarget: t => (t.provider === 'gcp' ? { instance: t.instanceConnectionName, ipType: t.ipType, route: t.route ?? 'connector' } : gcpForm.initial()),
	toTarget: s => ({ provider: 'gcp', instanceConnectionName: s.instance.trim(), ipType: s.ipType, ...(s.route === 'dataapi' ? { route: 'dataapi' as const } : {}) }),
};
