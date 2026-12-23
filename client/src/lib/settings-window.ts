import { useSyncExternalStore } from 'react';

import type { To } from '@/lib/page-nav';

/** The items of the app's settings (the rail's gear): what belongs to this device and the app, not to one account. */
export type AppItem = 'accounts' | 'desktop-ai' | 'color' | 'legal';
/** The items of one account's settings (the account row at the top of the list column). */
export type AccountItem = 'profile' | 'notifications' | 'privacy' | 'talk' | 'ai' | 'keys';
/** The items down the left of the settings screen of the desktop layout. */
export type SettingsItem = AppItem | AccountItem;

const APP_ITEMS: SettingsItem[] = ['accounts', 'desktop-ai', 'color', 'legal'];
/** Whether an item is one of the app's settings (the others are the open account's). */
export function isAppItem(item: SettingsItem): item is AppItem {
  return APP_ITEMS.includes(item);
}

type State = { open: boolean; item: SettingsItem; /** A screen to show in the item straight away (an address that was opened). */ to?: To };

let state: State = { open: false, item: 'accounts' };
const listeners = new Set<() => void>();
function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

/** Opens the settings screen (on an item, and on one of its screens when `to` is given; the item says whether it is the app's or the account's). It covers everything right of the rail. */
export function openSettingsWindow(item: SettingsItem = 'accounts', to?: To) {
  set({ open: true, item, to });
}

export function closeSettingsWindow() {
  if (state.open) set({ ...state, open: false, to: undefined });
}

export function useSettingsWindow(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
}

/** Which item of the settings screen shows an address of the app, with the screen to open in it (for an address opened by hand). */
export function settingsTarget(path: string, search: string): { item: SettingsItem; to?: To } | null {
  const q = (name: string) => new URLSearchParams(search).get(name) ?? undefined;
  const rest = (prefix: string) => decodeURIComponent(path.slice(prefix.length));
  switch (true) {
    case path === '/settings' || path === '/settings/profile':
      return { item: 'profile' };
    case path === '/app-settings':
      return { item: 'color' };
    case path === '/accounts':
      return { item: 'accounts' };
    case path === '/settings/terms' || path === '/settings/policy':
      return { item: 'legal', to: path };
    case path === '/settings/privacy':
      return { item: 'privacy' };
    case path === '/settings/blocked':
      return { item: 'privacy', to: path };
    case path === '/settings/talk':
      return { item: 'talk' };
    case path === '/settings/account' || path === '/settings/export-key' || path === '/settings/devices' || path === '/call-network':
      return { item: 'keys', to: path };
    case path === '/ai':
      return { item: 'ai' };
    case path === '/ai/level' || path === '/ai/mark' || path === '/ai/people':
      return { item: 'ai', to: { pathname: path, params: { layer: q('layer'), id: q('id') } } };
    case path === '/ai/custom' || path === '/ai/log' || path === '/ai/phone' || path === '/ai/desktop-needed':
      return { item: 'ai', to: path };
    case path.startsWith('/ai/mine/'):
      return { item: 'ai', to: { pathname: '/ai/mine/[id]', params: { id: rest('/ai/mine/') } } };
    case path.startsWith('/ai-about/'):
      return { item: 'ai', to: { pathname: '/ai-about/[id]', params: { id: rest('/ai-about/') } } };
    default:
      return null;
  }
}
