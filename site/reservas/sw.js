/*
 * Service Worker de «Faxina Reservas» (aplicación de Bertha).
 *
 * Sólo existe porque los navegadores móviles exigen un fetch handler para ofrecer
 * «Instalar aplicación». Su alcance queda limitado a la carpeta /reservas/ por la
 * propia ruta del fichero (y por el registro), así que la agenda original jamás
 * pasa por aquí: en GitHub Pages vive en la raíz del repositorio, fuera del scope.
 *
 * Reglas de privacidad:
 *   · No intercepta NINGUNA petición a la API: los envíos de reservas y las
 *     credenciales viajan siempre por la red, con sus cookies, sin copia local.
 *   · Sólo guarda la carcasa pública (HTML/CSS/JS/manifest/iconos).
 *   · No guarda respuestas con Set-Cookie ni métodos distintos de GET.
 */

const VERSION = 'reservas-v1';

/* El alcance real depende de dónde se publica: '/reservas/' en el servidor local y
   '/faxinacalendar/reservas/' en GitHub Pages. Se lee del registro, nunca se fija. */
const scopePath = () => {
  try {
    return new URL(self.registration.scope).pathname;
  } catch (err) {
    return '/reservas/';
  }
};
const SHELL = [
  './',
  './index.html',
  './reservas.css',
  './reservas.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-180.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      // Best-effort: un icono que falte no debe impedir la instalación.
      await Promise.all(SHELL.map((entry) => cache.add(entry).catch(() => null)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(scopePath())) return; // agenda y API quedan fuera
  if (url.pathname.includes('/api/')) return;

  if (request.mode === 'navigate') {
    // Red primero: la app siempre intenta la versión publicada.
    event.respondWith(
      (async () => {
        try {
          const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000));
          const response = await Promise.race([fetch(request), timeout]);
          if (response && response.ok) {
            const cache = await caches.open(VERSION);
            cache.put('./index.html', response.clone()).catch(() => null);
          }
          return response;
        } catch (err) {
          const cached = await caches.match('./index.html');
          return cached || new Response('Sem conexão. Tente novamente.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        }
      })(),
    );
    return;
  }

  // Carcasa: usa lo guardado y lo renueva en segundo plano.
  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(request.url);
      const network = fetch(request)
        .then((response) => {
          if (response && response.ok && !response.headers.get('set-cookie')) {
            cache.put(request.url, response.clone()).catch(() => null);
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })(),
  );
});
