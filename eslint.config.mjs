// Lint rules for the extension (GNOME Shell / GJS environment).
export default [
    {
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: 'module',
            globals: {
                global: 'readonly', console: 'readonly', imports: 'readonly',
                log: 'readonly', logError: 'readonly', print: 'readonly',
                TextEncoder: 'readonly', TextDecoder: 'readonly',
            },
        },
        rules: {
            'no-undef': 'error',
            'no-unused-vars': ['error', {argsIgnorePattern: '^_', caughtErrors: 'none'}],
            'no-empty': ['error', {allowEmptyCatch: true}],
            'prefer-const': 'error',
            'no-var': 'error',
            eqeqeq: 'error',
            'no-eval': 'error',
            'no-implied-eval': 'error',
            'no-new-func': 'error',
        },
    },
];
