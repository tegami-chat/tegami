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
  /** Puts the friend AI screen inside the settings screen: `rect` is the place of its content (the page's CSS px, from the viewport's top left), or null to take it away. */
  placeAi?: (rect: { x: number; y: number; width: number; height: number } | null) => void;
  /** Tells the desktop app the light or dark the person chose (null: follow the computer), so its own screens (the friend AI screen, the title bar) match. */
  setTheme?: (mode: 'light' | 'dark' | null) => void;
  /** Tells the page whether the friend AI screen shows beside the rail, now and on every change. Returns the way to stop. */
  aiShown?: (cb: (shown: boolean) => void) => () => void;
  /** Tells the desktop app whether this view's account is locked. */
  reportLocked?: (locked: boolean) => void;
  /** Tells the page which accounts are locked (by account id), now and on every change. Returns the way to stop. */
  lockedByAccount?: (cb: (map: Record<string, boolean>) => void) => () => void;
  /** Tells the page whether a friend AI on this computer is in trouble or signed out, now and on every change. Returns the way to stop. */
  aiWarning?: (cb: (trouble: boolean) => void) => () => void;
};

export function desktopBridge(): TegamiDesktop | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as { tegamiDesktop?: TegamiDesktop }).tegamiDesktop;
}

/** Which accounts are locked in the desktop app (by account id), or null when it does not tell. */
export function useDesktopLocked(): Record<string, boolean> | null {
  const [map, setMap] = useState<Record<string, boolean> | null>(null);
  useEffect(() => {
    const subscribe = desktopBridge()?.lockedByAccount;
    if (typeof subscribe !== 'function') return;
    return subscribe((m) => setMap(m));
  }, []);
  return map;
}

/** Whether a friend AI on this computer is in trouble (the desktop app tells), false when it does not. */
export function useDesktopAiWarning(): boolean {
  const [trouble, setTrouble] = useState(false);
  useEffect(() => {
    const subscribe = desktopBridge()?.aiWarning;
    if (typeof subscribe !== 'function') return;
    return subscribe((t) => setTrouble(!!t));
  }, []);
  return trouble;
}

/** Whether the desktop app shows the friend AI screen beside the rail (false in a browser). */
export function useDesktopAiShown(): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const subscribe = desktopBridge()?.aiShown;
    if (typeof subscribe !== 'function') return;
    return subscribe((s) => setShown(!!s));
  }, []);
  return shown;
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
