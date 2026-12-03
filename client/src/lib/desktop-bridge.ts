import { useEffect, useState } from 'react';

/**
 * What the desktop app's window (desktop/preload.js) offers the page, all optional: an older
 * desktop app, the browser and the phone apps have none of it, so every use checks for it first.
 */
export type TegamiDesktop = {
  desktop?: boolean;
  /** Shows another account's own window pane (the desktop app keeps one view per account). */
  showAccount?: (id: string) => void;
  /** Tells the page how many unread messages each account has (by account id), now and on every change. Returns the way to stop. */
  unreadByAccount?: (cb: (map: Record<string, number>) => void) => () => void;
  /** Opens the desktop app's own screen for the AIs on this computer. */
  openAi?: (where: 'add' | 'home') => void;
};

export function desktopBridge(): TegamiDesktop | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as { tegamiDesktop?: TegamiDesktop }).tegamiDesktop;
}

/** Unread counts per account id from the desktop app, or null when it does not tell. */
export function useDesktopUnread(): Record<string, number> | null {
  const [map, setMap] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    const subscribe = desktopBridge()?.unreadByAccount;
    if (typeof subscribe !== 'function') return;
    return subscribe((m) => setMap(m));
  }, []);
  return map;
}
