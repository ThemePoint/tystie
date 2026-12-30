<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import UiSelect from '../../ui/UiSelect.vue';
	import PasswordInput from '../../auth/PasswordInput.vue';
	import PathInput from './PathInput.vue';
	import { isServerPlatform, type ExtraField, type ServerPlatformId } from '../../../../shared/platforms';
	import { buildConnectionUrl, parseConnectionUrl } from '../../../../shared/connectionUrl';
	import { useConnectionForm } from '../formContext';
	import { sshUnsupported } from '../../../../shared/connectionSecurity';

	const { t } = useI18n();
	const { form, editing, platform, shown, applyUrl } = useConnectionForm();

	const hostForm = computed(() => (isServerPlatform(platform.value) ? platform.value.form : undefined));
	/** Field label: the platform's own wording (Snowflake: account, token; Oracle: service) or the default. */
	const label = (field: 'host' | 'database' | 'password' | 'user', fallback: string): string => {
		const key = hostForm.value?.labels?.[field];
		return key ? t(`connectionDialog.fields.${key}`) : t(fallback);
	};
	/** Extra connection parameters with a field of their own (Snowflake's warehouse, BigQuery's location). */
	function setParam(name: string, value: string): void {
		const next = { ...form.params };
		if (value.trim()) next[name] = value.trim();
		else delete next[name];
		form.params = next;
	}

	/** A parameter's value as the form shows it: unset means the first option of its field. */
	const paramValue = (name: string): string => form.params[name] ?? hostForm.value?.extraFields?.find(x => x.param === name)?.options?.[0]?.value ?? '';
	const extraShown = (extra: ExtraField): boolean => (!extra.auth || extra.auth.includes(form.auth)) && (!extra.when || extra.when.values.includes(paramValue(extra.when.param)));
	/** The login variant picked (NATS: token, NKey, …), for the `password` login only. */
	const variant = computed(() => {
		const v = hostForm.value?.loginVariants;
		return v && form.auth === 'password' ? v.variants[paramValue(v.param)] : undefined;
	});
	const userHidden = computed(() => {
		if (variant.value) return !variant.value.user;
		const hide = hostForm.value?.hideUser;
		return Array.isArray(hide) ? hide.includes(form.auth) : !!hide;
	});
	const secretShown = computed(() => form.auth === 'password' && variant.value?.secret !== null);
	const secretLabel = computed(() => (variant.value?.secret ? t(`connectionDialog.fields.${variant.value.secret}`) : label('password', 'connectionDialog.password')));
	/** Where host and port lead through SSM, IAP, SOCKS5 or HTTP. */
	const tunnelHint = computed(() => {
		const p = form.proxy;
		if (p.kind === 'ssm') return t('transports.hostHint.ssm');
		if (p.kind === 'iap') return t(p.iap.to === 'instance' ? 'transports.hostHint.iapInstance' : 'transports.hostHint.iapNetwork');
		if (p.kind === 'socks5' || p.kind === 'http') return t('transports.hostHint.relay');
		return '';
	});
	const authOptions = computed(() => (isServerPlatform(platform.value) ? platform.value.authMethods : []).map(value => ({ value, label: t(`authMethod.${hostForm.value?.authLabels?.[value] ?? value}`) })));

	// ---- URL ⇄ fields ----
	// The fields are the source of truth. The URL field shows them as a connection string (never with
	// the password); typing or pasting a valid URL fills the fields instead.
	const builtUrl = computed(() => buildConnectionUrl({ engine: form.engine as ServerPlatformId, host: form.host.trim(), port: form.port, database: form.database.trim(), user: form.auth === 'none' ? '' : form.user.trim(), params: form.params }));
	const url = ref<string>('');
	const urlFocused = ref<boolean>(false);
	const urlInvalid = ref<boolean>(false);
	watch(
		builtUrl,
		value => {
			if (!urlFocused.value) url.value = value;
		},
		{ immediate: true },
	);

	function onUrlInput(text: string): void {
		url.value = text;
		if (!text.trim()) {
			urlInvalid.value = false;
			return;
		}
		const parsed = parseConnectionUrl(text);
		urlInvalid.value = !parsed;
		if (parsed) applyUrl(parsed);
	}

	function onUrlBlur(): void {
		urlFocused.value = false;
		// Normalise (and drop a pasted password from view) once the user is done typing.
		if (!urlInvalid.value) url.value = builtUrl.value;
	}
</script>

<template>
	<p v-if="form.proxy.kind === 'kubectl'" class="rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-500">{{ t('connectionDialog.proxy.hostFromProxy') }}</p>
	<div v-else-if="!hostForm?.fixedHost" class="grid grid-cols-[1fr_6rem] gap-3">
		<label class="block">
			<span class="field-label">{{ label('host', 'connectionDialog.host') }}</span>
			<input v-model="form.host" class="field-input" spellcheck="false" :placeholder="hostForm?.hostPlaceholder ?? t('connectionDialog.hostPlaceholder')" :aria-invalid="!!shown('host')" />
			<p v-if="shown('host')" class="field-error">{{ shown('host') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.port') }}</span>
			<input v-model="form.port" class="field-input tabular-nums" inputmode="numeric" :aria-invalid="!!shown('port')" />
		</label>
	</div>
	<p v-if="shown('port') && form.proxy.kind !== 'kubectl' && !hostForm?.fixedHost" class="field-error -mt-3">{{ shown('port') }}</p>
	<p v-if="form.proxy.kind === 'ssh' && !hostForm?.fixedHost && !sshUnsupported(form.engine)" class="-mt-3 text-xs text-zinc-500">{{ t('connectionDialog.ssh.hostHint') }}</p>
	<p v-else-if="tunnelHint && !hostForm?.fixedHost && !sshUnsupported(form.engine)" class="-mt-3 text-xs text-zinc-500">{{ tunnelHint }}</p>

	<div class="grid grid-cols-2 gap-3">
		<div>
			<span class="field-label">{{ t('connectionDialog.auth') }}</span>
			<UiSelect v-model="form.auth" :options="authOptions" :label="t('connectionDialog.auth')" block />
		</div>
		<label v-if="!hostForm?.hideDatabase" class="block">
			<span class="field-label">{{ label('database', 'connectionDialog.database') }}</span>
			<input v-model="form.database" class="field-input" spellcheck="false" :placeholder="hostForm?.databasePlaceholder" />
		</label>
	</div>
	<div v-if="hostForm?.extraFields?.length" class="grid grid-cols-2 gap-3">
		<template v-for="extra in hostForm.extraFields.filter(extraShown)" :key="extra.param">
			<!-- A file (NATS creds): only the path is kept, main reads the file when connecting. -->
			<PathInput
				v-if="extra.file"
				:model-value="form.params[extra.param] ?? ''"
				class="col-span-2"
				:label="t(`connectionDialog.fields.${extra.label}`)"
				kind="key"
				:placeholder="extra.placeholder"
				@update:model-value="setParam(extra.param, $event)"
			/>
			<!-- A secret (Confluent's Schema Registry secret): into the vault with the connection, never into its parameters. -->
			<PasswordInput
				v-else-if="extra.secret"
				:model-value="form.paramSecrets[extra.param] ?? ''"
				:label="t(`connectionDialog.fields.${extra.label}`)"
				autocomplete="new-password"
				:placeholder="editing ? t('connectionDialog.passwordKeep') : undefined"
				compact
				@update:model-value="form.paramSecrets = { ...form.paramSecrets, [extra.param]: $event }"
			/>
			<component :is="extra.options ? 'div' : 'label'" v-else class="block">
				<span class="field-label">{{ t(`connectionDialog.fields.${extra.label}`) }}</span>
				<!-- A choice (Kafka's TLS and SASL mechanism); the first option is the default and stores nothing. -->
				<UiSelect
					v-if="extra.options"
					:model-value="form.params[extra.param] ?? extra.options[0]?.value ?? ''"
					:options="extra.options.map(o => ({ value: o.value, label: t(`connectionDialog.fields.${o.label}`) }))"
					:label="t(`connectionDialog.fields.${extra.label}`)"
					block
					@update:model-value="setParam(extra.param, $event)"
				/>
				<input v-else :value="form.params[extra.param] ?? ''" class="field-input" spellcheck="false" :placeholder="extra.placeholder" @input="setParam(extra.param, ($event.target as HTMLInputElement).value)" />
			</component>
		</template>
	</div>
	<p v-if="form.proxy.kind === 'kubectl' && form.transport === 'host' && form.proxy.secretName" class="-mb-2 text-xs text-zinc-500">{{
		t(form.proxy.secretUserKey ? 'transports.kube.fromSecret' : 'transports.kube.fromSecretPassword', { name: form.proxy.secretName })
	}}</p>
	<div v-if="form.auth !== 'none' && (!userHidden || secretShown)" class="grid grid-cols-2 gap-3">
		<label v-if="!userHidden" class="block">
			<span class="field-label">{{ label('user', 'connectionDialog.user') }}</span>
			<input v-model="form.user" class="field-input" spellcheck="false" autocomplete="off" />
		</label>
		<PasswordInput v-if="secretShown" v-model="form.password" :label="secretLabel" autocomplete="new-password" :placeholder="editing ? t('connectionDialog.passwordKeep') : undefined" compact />
	</div>

	<label v-if="form.proxy.kind !== 'kubectl'" class="block">
		<span class="field-label">{{ t('connectionDialog.url') }}</span>
		<input :value="url" class="field-input font-mono text-xs" spellcheck="false" autocomplete="off" :aria-invalid="urlInvalid" @focus="urlFocused = true" @blur="onUrlBlur" @input="onUrlInput(($event.target as HTMLInputElement).value)" />
		<p v-if="urlInvalid" class="field-error">{{ t('connectionDialog.invalidUrl') }}</p>
	</label>
</template>
