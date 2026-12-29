import { AZURE_TENANT_PATTERN } from '../../../../shared/platforms';
import AzureFields from './AzureFields.vue';
import type { CloudProviderForm } from '.';
import type { FieldErrors } from '../formContext';
import { portOrDefault, validateHostPort } from './shared';

export interface AzureFormState {
	host: string;
	/** Empty = the platform's default port. */
	port: string;
	tenantId: string;
}

export const azureForm: CloudProviderForm<AzureFormState> = {
	component: AzureFields,
	initial: () => ({ host: '', port: '', tenantId: '' }),
	validate: (s, t): FieldErrors => {
		const e = validateHostPort(s.host, s.port, t);
		if (s.tenantId.trim() && !AZURE_TENANT_PATTERN.test(s.tenantId.trim())) e.tenantId = t('connectionDialog.invalidTenant');
		return e;
	},
	fromTarget: t => (t.provider === 'azure' ? { host: t.host, port: String(t.port), tenantId: t.tenantId ?? '' } : azureForm.initial()),
	toTarget: (s, platform) => ({
		provider: 'azure',
		host: s.host.trim().toLowerCase(),
		port: portOrDefault(s.port, platform),
		...(s.tenantId.trim() ? { tenantId: s.tenantId.trim() } : {}),
	}),
};
