import {watch} from 'vue';
import {createI18n} from 'vue-i18n';
import {messages, pluralRules, resolveSupportedLocale} from '../../shared/i18n';
import type {TTheme} from '../../shared/types';
import {useActiveTheme} from '../composables/useActiveTheme';
import {getPlayerApi} from '../utils/playerApi';

export default defineNuxtPlugin(async (nuxtApp) => {
  const i18n = createI18n({
    legacy: false,
    locale: 'en',
    fallbackLocale: 'en',
    messages,
    pluralRules,
  });
  nuxtApp.vueApp.use(i18n);

  const themeState = useActiveTheme();
  let theme: TTheme | undefined;
  let locale = resolveSupportedLocale(navigator.languages.length ? navigator.languages : [navigator.language]);
  try {
    const api = await getPlayerApi();
    const settings = await api.getSettings();
    theme = settings.theme;
    locale = settings.locale;
    themeState.setExplicitTheme(theme ?? null);
  } catch {
    // Keep a usable browser-language interface if platform settings are unavailable.
  }

  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const applyActiveTheme = themeState.setActiveTheme;
  applyActiveTheme(theme ?? (media.matches ? 'dark' : 'light'));
  media.addEventListener('change', (event) => {
    if (themeState.explicitTheme.value) {
      return;
    }
    const nextTheme = event.matches ? 'dark' : 'light';
    applyActiveTheme(nextTheme);
  });

  i18n.global.locale.value = locale;
  document.documentElement.lang = locale;
  watch(i18n.global.locale, (activeLocale) => {
    document.documentElement.lang = activeLocale;
  });
});
