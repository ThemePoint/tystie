/** Texts that differ on Windows and Linux. macOS uses the regular keys (query.reveal, security.sleep.hint …). */
const platformEn = {
	reveal: {
		win32: 'Show in Explorer',
		linux: 'Show in file manager',
	},
	sleepHint: {
		win32: 'Locks as soon as the computer sleeps or the screen is locked.',
		linux: 'Locks as soon as the computer goes to sleep.',
	},
	/** backup.install: how to get a missing backup tool. */
	install: {
		win32: 'Install it, for example with winget, then try again',
		linux: 'Install it, for example with your package manager, then try again',
	},
};

export default platformEn;
