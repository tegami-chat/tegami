import { useSyncExternalStore } from 'react';

import type { To } from '@/lib/page-nav';

/** The items down the left of the settings window of the desktop layout. */
export type SettingsItem = 'account' | 'notifications' | 'ai' | 'color' | 'legal';

type State = { open: boolean; item: SettingsItem; /** A screen to show in the item straight away (an address that was opened). */ to?: To };

let state: State = { open: false, item: 'account' };
const listeners = new Set<() => void>();
function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

/** Opens the settings window (on an item, and on one of its screens when `to` is given). The columns behind it stay as they are. */
export function openSettingsWindow(item: SettingsItem = 'account', to?: To) {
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

/** Which item of the window shows an address of the app, with the screen to open in it (for an address opened by hand). */
export function settingsTarget(path: string, search: string): { item: SettingsItem; to?: To } | null {
  const q = (name: string) => new URLSearchParams(search).get(name) ?? undefined;
  const rest = (prefix: string) => decodeURIComponent(path.slice(prefix.length));
  switch (true) {
    case path === '/settings':
      return { item: 'account' };
    case path === '/app-settings':
      return { item: 'color' };
    case path === '/settings/terms' || path === '/settings/policy':
      return { item: 'legal', to: path };
    case path === '/settings/privacy' || path === '/settings/blocked' || path === '/settings/talk' || path === '/settings/profile' || path === '/settings/account' || path === '/settings/export-key' || path === '/settings/devices' || path === '/call-network':
      return { item: 'account', to: path };
    case path === '/ai':
      return { item: 'ai' };
    case path === '/ai/level' || path === '/ai/mark':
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
