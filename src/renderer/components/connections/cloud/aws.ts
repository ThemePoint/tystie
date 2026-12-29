import { AWS_PROFILE_PATTERN, AWS_REGION_PATTERN, awsRegionFromHost } from '../../../../shared/platforms';
import AwsFields from './AwsFields.vue';
import type { CloudProviderForm } from '.';
import type { FieldErrors } from '../formContext';
import { portOrDefault, validateHostPort } from './shared';

export interface AwsFormState {
	host: string;
	/** Empty = the platform's default port. */
	port: string;
	region: string;
	profile: string;
}

const regionOf = (s: AwsFormState): string => s.region.trim() || awsRegionFromHost(s.host) || '';

export const awsForm: CloudProviderForm<AwsFormState> = {
	component: AwsFields,
	initial: () => ({ host: '', port: '', region: '', profile: '' }),
	validate: (s, t): FieldErrors => {
		const e = validateHostPort(s.host, s.port, t);
		const region = regionOf(s);
		if (!region) e.region = t('connectionDialog.required');
		else if (!AWS_REGION_PATTERN.test(region)) e.region = t('connectionDialog.invalidRegion');
		if (s.profile.trim() && !AWS_PROFILE_PATTERN.test(s.profile.trim())) e.profile = t('connectionDialog.invalidProfile');
		return e;
	},
	fromTarget: t => (t.provider === 'aws' ? { host: t.host, port: String(t.port), region: t.region, profile: t.profile ?? '' } : awsForm.initial()),
	toTarget: (s, platform) => ({
		provider: 'aws',
		host: s.host.trim().toLowerCase(),
		port: portOrDefault(s.port, platform),
		region: regionOf(s),
		...(s.profile.trim() ? { profile: s.profile.trim() } : {}),
	}),
};
