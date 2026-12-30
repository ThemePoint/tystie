import './legacyStorage';
import './style.css';
import { createApp } from 'vue';
import App from './App.vue';
import i18n, { applyLocale } from './i18n';
import { installTooltips } from './composables/useTooltip';
import { applyTheme } from './composables/useTheme';
import { applyPlatform } from './platform';

async function start(): Promise<void> {
	applyPlatform();
	// Apply the saved language first, so the UI never flashes in the default one.
	const preferences = await window.api.preferences.get();
	applyLocale(preferences.locale);
	applyTheme(preferences.theme ?? 'system');
	const app = createApp(App);
	// Renderer errors go to the app log (log panel + file), not only to the hidden devtools console.
	app.config.errorHandler = (err, _instance, info) => {
		console.error(err);
		window.api.logs.write('error', `Vue (${info}): ${(err as Error)?.stack ?? String(err)}`);
	};
	app.use(i18n).mount('#app');
	installTooltips();
}

window.addEventListener('error', e => window.api.logs.write('error', e.error?.stack ?? e.message));
window.addEventListener('unhandledrejection', e => window.api.logs.write('error', `Unhandled: ${(e.reason as Error)?.stack ?? String(e.reason)}`));

void start();
