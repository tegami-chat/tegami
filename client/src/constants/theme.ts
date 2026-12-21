import { useSyncExternalStore } from 'react';
import { Appearance, Platform, useColorScheme } from 'react-native';
import { desktopBridge } from '@/lib/desktop-bridge';

// Forest green with a Nostr purple accent (decided 2026-11-13, option A). The tones come from
// Material Color Utilities (Material Design 3, seed #1d6b4b), so text and backgrounds keep
// readable contrast in both light and dark.
export const Colors = {
  light: {
    background: '#f5fbf4',
    surface: '#ffffff',
    text: '#171d19',
    muted: '#404943',
    line: '#c0c9c1',
    accent: '#106c4a',
    onAccent: '#ffffff',
    danger: '#ba1a1a',
    mine: '#a1f4c8',
    theirs: '#e4ebe4',
    // The small round label for a date or a call in the chat.
    pill: '#dfe7df',
    nostr: '#7c2eda',
    // The desktop layout: the rail of icons, a row under the mouse, the open chat in the list.
    // Steps of ground, darkest to lightest: rail, pane (the list column), background (the open screen). No lines between them.
    rail: '#dce4dc',
    pane: '#e9f0e9',
    hover: '#e4ebe4',
    selected: '#d3e8da',
  },
  dark: {
    background: '#111412',
    surface: '#1b211d',
    text: '#dee4de',
    muted: '#c0c9c1',
    line: '#404943',
    accent: '#8fd5b0',
    onAccent: '#003824',
    danger: '#e05245',
    mine: '#005236',
    theirs: '#262d28',
    pill: '#0a0d0b',
    nostr: '#d8b9ff',
    rail: '#070908',
    pane: '#0d100e',
    hover: '#232a25',
    selected: '#1f3a2c',
  },
} as const;

export type Palette = Record<keyof (typeof Colors)['light'], string>;

// Light or dark, chosen with the switch on the first screen and in the settings (the same
// switch as tegami.chat). Until the person picks one, the app follows the device. The choice is
// for this browser, not the account, so it is stored under a device-wide name.
export type Mode = 'light' | 'dark';
const MODE_KEY = 'tegami.theme';
const modeListeners = new Set<() => void>();
function readMode(): Mode | null {
  try {
    const v = globalThis.localStorage?.getItem(MODE_KEY);
    return v === 'light' || v === 'dark' ? v : null;
  } catch {
    return null;
  }
}
let chosen: Mode | null = readMode();

// iPhone and Android: the system's own parts (the navigation bar's title, the search bar, the tab
// bar, the settings list, alerts) draw in the system's light or dark, not in Tegami's palette. Tell
// the system the person's choice, or the device's own setting when there is none, so they match.
// The desktop app: its own friend AI screen and the window's title bar follow the computer's light
// or dark unless they are told the person's choice.
function tellSystem(mode: Mode | null) {
  if (Platform.OS === 'web') {
    desktopBridge()?.setTheme?.(mode);
    return;
  }
  Appearance.setColorScheme(mode ?? 'unspecified');
}
tellSystem(chosen);

export function setMode(next: Mode) {
  chosen = next;
  try {
    globalThis.localStorage?.setItem(MODE_KEY, next);
  } catch {}
  tellSystem(next);
  modeListeners.forEach((l) => l());
}

/** Light or dark: the person's choice, or the device's when they have not chosen. */
export function useMode(): Mode {
  const device = useColorScheme();
  const mode = useSyncExternalStore(
    (l) => {
      modeListeners.add(l);
      return () => modeListeners.delete(l);
    },
    () => chosen,
    () => chosen,
  );
  return mode ?? (device === 'dark' ? 'dark' : 'light');
}

export function usePalette(): Palette {
  return useMode() === 'dark' ? Colors.dark : Colors.light;
}
