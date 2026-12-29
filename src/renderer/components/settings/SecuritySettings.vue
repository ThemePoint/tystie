<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { AUTO_LOCK_MINUTES, type AutoLockMinutes, type Preferences } from '../../../shared/ipc';
	import UiSelect from '../ui/UiSelect.vue';
	import UiSwitch from '../ui/UiSwitch.vue';
	import ChangePasswordDialog from './ChangePasswordDialog.vue';
	import TouchIdDialog from './TouchIdDialog.vue';
	import { useSession } from '../../composables/useSession';
	import { showToast } from '../../composables/useToast';
	import { platformText } from '../../keys';

	/** Master password, Touch ID and when the vault locks by itself. */
	const { t } = useI18n();
	const { state } = useSession();

	const changing = ref<boolean>(false);
	const enablingTouchId = ref<boolean>(false);
	const touchId = ref<{ available: boolean; enabled: boolean }>({ available: false, enabled: false });
	const loadTouchId = async (): Promise<void> => {
		touchId.value = await window.api.session.touchId.status(state.value?.unlockedAccountId ?? null).catch(() => ({ available: false, enabled: false }));
	};

	const prefs = ref<Pick<Preferences, 'autoLockMinutes' | 'lockOnSleep'>>({ autoLockMinutes: 15, lockOnSleep: true });
	onMounted(async () => {
		const loaded = await window.api.preferences.get();
		prefs.value = { autoLockMinutes: loaded.autoLockMinutes ?? 15, lockOnSleep: loaded.lockOnSleep ?? true };
		await loadTouchId();
	});

	const minutesOptions = computed(() => AUTO_LOCK_MINUTES.map(n => ({ value: String(n), label: n === 0 ? t('security.autoLock.never') : t('security.autoLock.after', { n }) })));
	const autoLock = computed({
		get: () => String(prefs.value.autoLockMinutes),
		set: value => void save({ autoLockMinutes: Number(value) as AutoLockMinutes }),
	});
	const lockOnSleep = computed({
		get: () => prefs.value.lockOnSleep,
		set: value => void save({ lockOnSleep: value }),
	});
	async function save(patch: Partial<Preferences>): Promise<void> {
		const next = await window.api.preferences.update(patch);
		prefs.value = { autoLockMinutes: next.autoLockMinutes, lockOnSleep: next.lockOnSleep };
	}

	/** The switch: on asks for the password (dialog), off removes the stored key right away. */
	const touchIdSwitch = computed({
		get: () => touchId.value.enabled,
		set: async on => {
			if (on) {
				enablingTouchId.value = true;
				return;
			}
			await window.api.session.touchId.disable();
			await loadTouchId();
			showToast(t('security.touchId.disabled'), 'success', 2500);
		},
	});
	async function onTouchIdEnabled(): Promise<void> {
		await loadTouchId();
		showToast(t('security.touchId.enabled'), 'success', 2500);
	}
</script>

<template>
	<div class="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('security.password.label') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('security.password.rowHint') }}</div>
			</div>
			<button type="button" class="btn-secondary" @click="changing = true">{{ t('security.password.action') }}</button>
		</div>
		<div v-if="touchId.available" class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('security.touchId.label') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('security.touchId.rowHint') }}</div>
			</div>
			<UiSwitch v-model="touchIdSwitch" :label="t('security.touchId.label')" />
		</div>
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('security.autoLock.label') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('security.autoLock.hint') }}</div>
			</div>
			<div class="w-44 shrink-0"><UiSelect v-model="autoLock" block :label="t('security.autoLock.label')" :options="minutesOptions" /></div>
		</div>
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('security.sleep.label') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ platformText('security.sleep.hint', 'sleepHint') }}</div>
			</div>
			<UiSwitch v-model="lockOnSleep" :label="t('security.sleep.label')" />
		</div>
	</div>
	<ChangePasswordDialog v-if="changing" @close="changing = false" />
	<TouchIdDialog v-if="enablingTouchId" @close="enablingTouchId = false" @enabled="onTouchIdEnabled" />
</template>
