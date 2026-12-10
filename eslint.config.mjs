export default [
  {
    // Los `.mjs` son siempre módulos ES (incluida esta propia configuración).
    files: ['**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        require: 'readonly', module: 'writable', process: 'readonly', console: 'readonly',
        Buffer: 'readonly', __dirname: 'readonly', __filename: 'readonly', URL: 'readonly',
        URLSearchParams: 'readonly', fetch: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
        setInterval: 'readonly', clearInterval: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly',
        globalThis: 'readonly', Intl: 'readonly', Date: 'readonly', JSON: 'readonly', Map: 'readonly',
        Set: 'readonly', Promise: 'readonly', Error: 'readonly', RegExp: 'readonly', Number: 'readonly',
        String: 'readonly', Array: 'readonly', Object: 'readonly', Boolean: 'readonly', Math: 'readonly',
        Symbol: 'readonly', AbortController: 'readonly', Headers: 'readonly', Response: 'readonly',
        Request: 'readonly', FormData: 'readonly', Blob: 'readonly', structuredClone: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly', module: 'writable', process: 'readonly', console: 'readonly',
        Buffer: 'readonly', __dirname: 'readonly', __filename: 'readonly', URL: 'readonly',
        URLSearchParams: 'readonly', fetch: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly',
        setInterval: 'readonly', clearInterval: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly',
        globalThis: 'readonly', Intl: 'readonly', Date: 'readonly', JSON: 'readonly', Map: 'readonly',
        Set: 'readonly', Promise: 'readonly', Error: 'readonly', RegExp: 'readonly', Number: 'readonly',
        String: 'readonly', Array: 'readonly', Object: 'readonly', Boolean: 'readonly', Math: 'readonly',
        Symbol: 'readonly', AbortController: 'readonly', Headers: 'readonly', Response: 'readonly',
        Request: 'readonly', FormData: 'readonly', Blob: 'readonly', structuredClone: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['site/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        window: 'readonly', document: 'readonly', navigator: 'readonly', location: 'readonly',
        localStorage: 'readonly', sessionStorage: 'readonly', fetch: 'readonly', console: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        globalThis: 'readonly', Intl: 'readonly', Date: 'readonly', JSON: 'readonly', Map: 'readonly',
        Set: 'readonly', Promise: 'readonly', Error: 'readonly', RegExp: 'readonly', Number: 'readonly',
        String: 'readonly', Array: 'readonly', Object: 'readonly', Boolean: 'readonly', Math: 'readonly',
        URL: 'readonly', URLSearchParams: 'readonly', AbortController: 'readonly', getComputedStyle: 'readonly',
        matchMedia: 'readonly', requestAnimationFrame: 'readonly', HTMLElement: 'readonly', Node: 'readonly',
        CustomEvent: 'readonly', Event: 'readonly', Blob: 'readonly', FormData: 'readonly', alert: 'readonly',
        confirm: 'readonly', crypto: 'readonly', history: 'readonly', screen: 'readonly',
        // Service Worker (site/reservas/sw.js): entorno propio, sin acceso al DOM.
        self: 'readonly', caches: 'readonly', clients: 'readonly', Response: 'readonly',
        Request: 'readonly', Headers: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
  {
    // Los arneses de navegador incrustan código de página en page.evaluate: necesitan
    // los globales del navegador además de los de Node.
    files: ['tests/**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: {
        document: 'readonly', window: 'readonly', navigator: 'readonly', sessionStorage: 'readonly',
        localStorage: 'readonly', fetch: 'readonly', getComputedStyle: 'readonly', console: 'readonly',
        process: 'readonly', require: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
        caches: 'readonly', crypto: 'readonly', location: 'readonly',
      },
    },
  },
  { ignores: ['node_modules/**', 'lib/migrations.generated.js'] },
];
