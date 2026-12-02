// The list of devices that are logged in to this account (settings > アカウント > ログイン中の端末).
//
// Every device keeps a random id for each account and, when the app opens and every few hours after,
// sends a small record about itself to my own key, sealed like any private message (kind DEVICE_KIND
// inside a gift wrap, so the relay sees only an envelope for me): its name, its kind and the time.
// My other devices keep the newest record of each id and show the list.
//
// 「ログアウト」 on another device's row sends DEVICE_LOGOUT_KIND with that device's id. The device that
// is meant takes it the next time it is open and removes the account from itself, as 「この端末から削除」 does.
// It is a request: a device that is off, lost or running an older app does not take it.

import { Platform } from 'react-native';

import { k, load, save } from './storage';

/** Rumor kind of a device's record about itself, sent to my own key (10103 and 10104 are taken by groups, see lib/groups.ts and lib/ai-actions.ts). */
export const DEVICE_KIND = 10105;
/** Rumor kind of the request 「この端末からアカウントを削除してください」, sent to my own key. */
export const DEVICE_LOGOUT_KIND = 10106;
/** A device not heard from for this long is not listed. */
export const DEVICE_SHOW_SECONDS = 30 * 24 * 60 * 60;
/** A device says it is there this often while the app is open. */
export const DEVICE_REFRESH_MS = 3 * 60 * 60 * 1000;

export type DeviceKind = 'ios' | 'android' | 'web' | 'desktop';
export type DeviceInfo = { id: string; n: string; t: DeviceKind; at: number };

const ID = /^[0-9a-f]{32}$/;

/** This device's id for the open account (made once). */
export function deviceId(): string {
  const have = load<string | null>(k('deviceId'), null);
  if (have && ID.test(have)) return have;
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  save(k('deviceId'), id);
  return id;
}

/** What kind of device this is, and the name the list shows for it. */
export function thisDevice(): { n: string; t: DeviceKind } {
  if (Platform.OS === 'ios') {
    const idiom = (Platform.constants as { interfaceIdiom?: string }).interfaceIdiom;
    return { n: idiom === 'pad' ? 'iPad' : 'iPhone', t: 'ios' };
  }
  if (Platform.OS === 'android') return { n: 'Android', t: 'android' };
  const ua = globalThis.navigator?.userAgent ?? '';
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  if ((globalThis as { tegamiDesktop?: { desktop?: boolean } }).tegamiDesktop?.desktop) return { n: `デスクトップ版${os ? `（${os}）` : ''}`, t: 'desktop' };
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'ブラウザ';
  return { n: `${browser}${os ? `（${os}）` : ''}`, t: 'web' };
}

/** A record from a device, or null when it is not one. The time is the rumor's, not the sender's claim. */
export function parseDevice(content: string, at: number): DeviceInfo | null {
  try {
    const d = JSON.parse(content) as { v?: number; id?: unknown; n?: unknown; t?: unknown };
    if (d?.v !== 1 || typeof d.id !== 'string' || !ID.test(d.id) || typeof d.n !== 'string' || !d.n.trim()) return null;
    const t: DeviceKind = d.t === 'ios' || d.t === 'android' || d.t === 'desktop' ? d.t : 'web';
    return { id: d.id, n: d.n.trim().slice(0, 40), t, at };
  } catch {
    return null;
  }
}

/** The id a logout request is for, or null. */
export function parseLogout(content: string): string | null {
  try {
    const d = JSON.parse(content) as { v?: number; to?: unknown };
    return d?.v === 1 && typeof d.to === 'string' && ID.test(d.to) ? d.to : null;
  } catch {
    return null;
  }
}

/** Keeps the newest record of each id and drops the ones older than 30 days. */
export function mergeDevice(list: DeviceInfo[], d: DeviceInfo, now = Math.floor(Date.now() / 1000)): DeviceInfo[] {
  const rest = list.filter((x) => x.id !== d.id);
  const old = list.find((x) => x.id === d.id);
  return [...rest, old && old.at > d.at ? old : d].filter((x) => now - x.at < DEVICE_SHOW_SECONDS).sort((a, b) => b.at - a.at);
}
