import {createHash} from 'node:crypto';
import {BROWSER_PRE_PAINT_THEME_SCRIPT} from './shared/theme';

const isBrowserBuild = process.env.EVB_PLAYER_WEB === '1';
const inlineScriptPattern = /<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/json["'])[^>]*>([\s\S]*?)<\/script>/gu;

function createContentSecurityPolicy(scriptHashes: Iterable<string>) {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    ['script-src', "'self'", ...[...scriptHashes].sort()].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
  ].join('; ');
}

export default defineNuxtConfig({
  modules: ['@nuxt/ui'],
  css: ['~/assets/css/main.css'],
  ssr: false,
  pages: false,
  devtools: {enabled: false},
  ui: {colorMode: false},
  // Ship every icon inside the app. The default provider for ssr: false fetches icons from the Iconify API at runtime.
  icon: {
    provider: 'none',
    clientBundle: {scan: {globInclude: ['app/**/*.{vue,ts}', 'shared/ui/**/*.{vue,ts}', 'shared/i18n/locales.ts']}},
  },
  compatibilityDate: '2026-09-22',
  app: {
    baseURL: process.env.EVB_PLAYER_WEB === '1' || process.env.EVB_PLAYER_DEV_SERVER_URL || process.env.NODE_ENV === 'development' ? '/' : './',
    head: {
      title: 'EVB Player',
      link: [{rel: 'icon', type: 'image/png', href: './favicon.png'}],
      meta: [
        {name: 'viewport', content: 'width=device-width, initial-scale=1'},
        {name: 'theme-color', content: '#101214'},
      ],
      // The desktop preload provides the theme the main process chose, so the first frame paints in it.
      // The browser version reads the theme it saved, falling back to the system one.
      script: isBrowserBuild ? [{innerHTML: BROWSER_PRE_PAINT_THEME_SCRIPT}] : [{innerHTML: "document.documentElement.classList.add(window.evbPlayerInitialTheme||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'))"}],
    },
  },
  nitro: {
    preset: isBrowserBuild ? 'vercel-static' : 'static',
    // Vercel serves a Build Output API directory as built, so response headers belong here rather than in vercel.json.
    // Nitro's own /_nuxt cache route matches first on Vercel, so the assets need the header there too.
    routeRules: isBrowserBuild ? {'/**': {headers: {'x-content-type-options': 'nosniff'}}, '/_nuxt/**': {headers: {'x-content-type-options': 'nosniff'}}} : {},
  },
  hooks: {
    // The browser version's HTML is prerendered, so its inline scripts are known once prerendering ends.
    // Hash them into a CSP header before the Vercel preset writes its route config.
    'nitro:init'(nitro) {
      if (!isBrowserBuild) {
        return;
      }
      const scriptHashes = new Set<string>();
      nitro.hooks.hook('prerender:generate', (route) => {
        if (typeof route.contents !== 'string' || !route.fileName?.endsWith('.html')) {
          return;
        }
        // The app mounts within the entry module, so blocking render on it avoids painting an empty page first.
        route.contents = route.contents.replace(/<script type="module" src="([^"]+)"/u, '<script type="module" blocking="render" src="$1"');
        for (const [, body] of route.contents.matchAll(inlineScriptPattern)) {
          scriptHashes.add(`'sha256-${createHash('sha256').update(body ?? '').digest('base64')}'`);
        }
      });
      nitro.hooks.hook('prerender:done', () => {
        if (!scriptHashes.size) {
          throw new Error('No prerendered HTML to hash for the Content-Security-Policy');
        }
        const rule = nitro.options.routeRules['/**'] ?? {};
        rule.headers = {...rule.headers, 'content-security-policy': createContentSecurityPolicy(scriptHashes)};
        nitro.options.routeRules['/**'] = rule;
      });
    },
  },
  typescript: {
    strict: true,
    typeCheck: true,
  },
});
