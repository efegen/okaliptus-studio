import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { legacyCssPlugin } from './scripts/legacy-css.mjs'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Okaliptus Yoga Studio',
        short_name: 'Okaliptus',
        description: 'Okaliptus Yoga stüdyo yönetim paneli',
        theme_color: '#f5efe6',
        background_color: '#f5efe6',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        lang: 'tr',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'pwa-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // Web Push handler'ları üretilen SW'ye dahil edilir (public/push-sw.js).
        // Mevcut precache/runtimeCaching kurulumu değişmez.
        importScripts: ['push-sw.js'],
        navigateFallback: '/index.html',
        // Eski tarayıcı CSS kopyası (scripts/legacy-css.mjs) ön belleğe
        // alınmaz: yeni cihazlar onu hiç indirmesin. Yalnız onu isteyen eski
        // tarayıcıda aşağıdaki çalışma zamanı önbelleğine düşer.
        globIgnores: ['**/node_modules/**/*', '**/*.legacy-*.css'],
        runtimeCaching: [
          {
            urlPattern: ({ url, request }) =>
              request.method === 'GET' &&
              /^\/(kpi|lessons|calendar-events|students|packages|product-sales|products|settings|instructors|lesson-types|audit-logs|movements)/.test(url.pathname),
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-cache',
              expiration: { maxEntries: 100, maxAgeSeconds: 300 },
              networkTimeoutSeconds: 5,
              plugins: [{
                fetchDidSucceed: async ({ response }) => {
                  if (response.status === 401) {
                    const cache = await caches.open('api-cache');
                    const keys = await cache.keys();
                    await Promise.all(keys.map(k => cache.delete(k)));
                    const clients = await self.clients.matchAll();
                    clients.forEach(c => c.postMessage({ type: 'auth:unauthorized' }));
                  }
                  return response;
                },
              }],
            },
          },
          {
            // Tüm resimler (same-origin SPA asset'leri + cross-origin Trendyol/HB CDN
            // ürün görselleri) ve fontlar. cacheableResponse statuses: [0, 200] —
            // CDN'den gelen opaque (cross-origin no-cors) yanıtları kabul eder; bu
            // olmadan Workbox onları sessizce cache'lemiyor ve her gezindiğinde
            // resim tekrar yükleniyor.
            urlPattern: ({ request }) =>
              request.destination === 'image' || request.destination === 'font',
            handler: 'CacheFirst',
            options: {
              cacheName: 'image-font-cache',
              cacheableResponse: { statuses: [0, 200] },
              expiration: {
                maxEntries: 300,
                maxAgeSeconds: 60 * 60 * 24 * 30, // 30 gün
              },
            },
          },
          {
            urlPattern: ({ url }) => /\.legacy-[\w-]+\.css$/.test(url.pathname),
            handler: 'CacheFirst',
            options: {
              cacheName: 'legacy-css',
              expiration: { maxEntries: 4 },
            },
          },
        ],
      },
    }),
    // oklch()/color-mix() tanımayan tarayıcılar (iOS < 16.2 vb.) için ayrı CSS.
    legacyCssPlugin(),
  ],
  server: {
    // Windows'ta "localhost" IPv4 (127.0.0.1) ve IPv6 (::1) arasında kararsız
    // çözülebiliyor. Vite varsayılanı yalnız IPv6'ya bağlanınca tarayıcı IPv4'e
    // düşüp bağlanamıyor ya da eski bir örneğe takılıyordu. host: true → tüm
    // arabirimlere (0.0.0.0, IPv4 dahil) bağla; strictPort → port doluysa sessizce
    // 5174'e kaymak yerine hata ver (böylece hangi portta olduğun hep belli).
    host: true,
    strictPort: true,
    proxy: {
      '^/(auth|kpi|lessons|students|payments|packages|product-sales|products|channels|trendyol|hepsiburada|marketplace-products|settings|instructors|lesson-types|health|audit-logs|movements|calendar-events|push|users|notification-settings|events|notes|site-inquiries|site-stats|live)': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {
      '^/(auth|kpi|lessons|students|payments|packages|product-sales|products|channels|trendyol|hepsiburada|marketplace-products|settings|instructors|lesson-types|health|audit-logs|movements|calendar-events|push|users|notification-settings|events|notes|site-inquiries|site-stats|live)': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/__tests__/setup.js'],
    globals: true,
    css: false,
  },
})
