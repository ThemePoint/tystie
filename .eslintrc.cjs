module.exports = {
	root: true,
	parser: 'vue-eslint-parser',
	extends: [
		'eslint:recommended',
		'plugin:@typescript-eslint/recommended',
		'plugin:vue/vue3-recommended',
		// Must be last: turns off ESLint rules that conflict with Prettier so
		// Prettier owns formatting and ESLint owns code quality.
		'prettier',
	],
	plugins: ['@typescript-eslint'],
	parserOptions: {
		ecmaVersion: 2022,
		sourceType: 'module',
		// Parse <script> blocks in .vue files with the TS parser.
		parser: '@typescript-eslint/parser',
		extraFileExtensions: ['.vue'],
	},
	env: {
		browser: true,
		es2022: true,
		node: true,
	},
	rules: {
		'no-console': 'off',
		'vue/multi-word-component-names': 'off',
		'vue/require-v-for-key': 'off',
		'vue/require-default-prop': 'off',
		'vue/no-v-html': 'off',
		'@typescript-eslint/ban-types': 'off',
		'no-unused-vars': 'off',
		'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
		// Require explicit types on properties/members/parameters.
		'@typescript-eslint/typedef': [
			'error',
			{
				propertyDeclaration: true,
				parameter: true,
				memberVariableDeclaration: true,
			},
		],
	},
};
