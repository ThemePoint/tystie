import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

// https://vitejs.dev/config
export default defineConfig({
	plugins: [vue(), tailwindcss()],
	resolve: {
		alias: {
			'@': fileURLToPath(new URL('./src/renderer', import.meta.url)),
		},
	},
	// Scan all renderer sources up front: a dependency found only while the app loads makes Vite
	// re-optimize and reload mid-start, which can leave the window blank.
	optimizeDeps: { entries: ['index.html', 'src/renderer/**/*.{vue,ts}'] },
	server: {
		// Off the default 5173 so it doesn't clash with other local Vite projects.
		port: 5373,
	},
});
