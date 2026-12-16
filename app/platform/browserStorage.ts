import type {IPlayerSettings, IRecentFolder, TFolderProgress, TLocale} from '../../shared/types';
import {isSupportedLocale, resolveSupportedLocale} from '../../shared/i18n';
import {BROWSER_SETTINGS_KEY, isTheme} from '../../shared/theme';
import {isPlainRecord, isStoredIdentifier, sanitizeProgress, sanitizeRecentFolders, summarizeRecentFolders} from '../../shared/state';

// The browser version's saved state and settings. Kept apart from browserPlayerApi so startup can read them
// synchronously without loading the folder scanner.

export interface IStoredBrowserState {
  recentFolders: IRecentFolder[];
  progress: Record<string, TFolderProgress>;
  lastFolderId: string | null;
}

const STATE_KEY = 'evb-player-web-state';
const SETTINGS_KEY = BROWSER_SETTINGS_KEY;
const stateDefault = (): IStoredBrowserState => ({recentFolders: [], progress: Object.create(null) as Record<string, TFolderProgress>, lastFolderId: null});
let browserState: IStoredBrowserState | null = null;
let stateCanBeWritten = true;
let browserSettings: IPlayerSettings | null = null;
let settingsCanBeWritten = true;

export function readStoredState() {
  if (browserState) {
    return browserState;
  }
  try {
    const saved = localStorage.getItem(STATE_KEY);
    if (saved === null) {
      browserState = stateDefault();
      return browserState;
    }
    const parsed: unknown = JSON.parse(saved);
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.progress)) {
      stateCanBeWritten = false;
      browserState = stateDefault();
      return browserState;
    }
    if (!Array.isArray(parsed.recentFolders)) {
      stateCanBeWritten = false;
      browserState = stateDefault();
      return browserState;
    }
    const recentFolders = sanitizeRecentFolders(parsed.recentFolders, () => true);
    const lastFolderId = parsed.lastFolderId;
    if (lastFolderId !== null && !isStoredIdentifier(lastFolderId)) {
      stateCanBeWritten = false;
      browserState = stateDefault();
      return browserState;
    }
    browserState = {recentFolders, progress: sanitizeProgress(parsed.progress), lastFolderId};
  } catch {
    stateCanBeWritten = false;
    browserState = stateDefault();
  }
  return browserState;
}

export function writeStoredState() {
  if (!stateCanBeWritten) {
    return;
  }
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(readStoredState()));
  } catch {
    stateCanBeWritten = false;
  }
}

function defaultSettings(): IPlayerSettings {
  return {
    locale: resolveSupportedLocale(navigator.languages.length ? navigator.languages : [navigator.language]),
    skippedUpdateVersion: null,
  };
}

export function readStoredSettings() {
  if (browserSettings) {
    return browserSettings;
  }
  try {
    const saved = localStorage.getItem(SETTINGS_KEY);
    if (saved === null) {
      browserSettings = defaultSettings();
      return browserSettings;
    }
    const parsed: unknown = JSON.parse(saved);
    if (!isPlainRecord(parsed)
      || !isSupportedLocale(parsed.locale)
      || (parsed.skippedUpdateVersion !== undefined
        && parsed.skippedUpdateVersion !== null
        && (typeof parsed.skippedUpdateVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(parsed.skippedUpdateVersion)))) {
      settingsCanBeWritten = false;
      browserSettings = defaultSettings();
      return browserSettings;
    }
    browserSettings = {
      theme: isTheme(parsed.theme) ? parsed.theme : undefined,
      locale: parsed.locale as TLocale,
      skippedUpdateVersion: typeof parsed.skippedUpdateVersion === 'string' ? parsed.skippedUpdateVersion : null,
    };
  } catch {
    settingsCanBeWritten = false;
    browserSettings = defaultSettings();
  }
  return browserSettings;
}

export function writeStoredSettings() {
  if (!settingsCanBeWritten) {
    return;
  }
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(readStoredSettings()));
  } catch {
    settingsCanBeWritten = false;
  }
}

export function readRecentFolderSummaries() {
  const state = readStoredState();
  return summarizeRecentFolders(state.recentFolders, state.progress);
}
