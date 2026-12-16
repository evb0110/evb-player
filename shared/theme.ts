import type {TTheme} from './types';

export const BROWSER_SETTINGS_KEY = 'evb-player-web-settings';

export function isTheme(value: unknown): value is TTheme {
  return value === 'light' || value === 'dark';
}

export function setDocumentTheme(theme: TTheme) {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  root.style.colorScheme = theme;
}

// Runs in the browser version's static <head> before the first paint: the saved theme, else the system one.
export const BROWSER_PRE_PAINT_THEME_SCRIPT = `(()=>{let t;try{t=JSON.parse(localStorage.getItem(${JSON.stringify(BROWSER_SETTINGS_KEY)})||'{}').theme}catch{}if(t!=='light'&&t!=='dark')t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';const r=document.documentElement;r.classList.add(t);r.style.colorScheme=t})()`;
