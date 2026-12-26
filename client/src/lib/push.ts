// Notifications on the web (Web Push). The relay keeps this device's push address for
// my key (one browser has one push address; each account on it registers it with its own key) and sends an empty push when an envelope for me arrives; the service worker
// (public/sw.js) shows "新しいメッセージがあります". Nothing about the message leaves
// the relay. iPhone allows web notifications only for a web app added to the Home Screen.

import { relayHttp, signedFetch } from './relay-http';
import { hasKey, otherAccountsHave } from './accounts';
import { k, load, openScope, remove, save } from './storage';
import type { NotificationTap } from './push-core';
import { inTurn, timed, turnedOff, wantedOn } from './push-order';
import { fromB64u } from './vault';

export type PushState = 'on' | 'off' | 'denied' | 'needs-home-screen' | 'unsupported';

function isIos() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function installed() {
  return (navigator as { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
}
export function pushSupported() {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/** Registers the service worker early, so a push can be shown even when the app is closed. */
export function registerServiceWorker() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // No service worker (private mode, old browser): the app works without notifications.
  });
}

export function pushState(): PushState {
  if (!pushSupported()) return isIos() && !installed() ? 'needs-home-screen' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return load<string | null>(k('push'), null) && Notification.permission === 'granted' ? 'on' : 'off';
}

/** Tells the relay about this device, signed with my key (NIP-98). */
async function tellRelay(method: 'POST' | 'DELETE', endpoint: string, secret: Uint8Array, keys?: { p256dh?: string; auth?: string }) {
  // keys: this device's push keys, so the relay can say (encrypted for this device) whether
  // a message arrived or a call is ringing.
  const body = keys?.p256dh && keys.auth ? { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } } : { endpoint };
  const res = await timed((signal) => signedFetch(method, '/push', JSON.stringify(body), secret, {}, signal));
  if (!res.ok) throw new Error(`relay said ${res.status}`);
}

/** Asks for permission, subscribes this device and registers it with the relay. */
export async function enablePush(secret: Uint8Array): Promise<PushState> {
  if (!pushSupported()) return pushState();
  // The open account can change while this waits: keep to the one it started for.
  const saveAt = k('push');
  // Turning them off after this call gives this one up.
  const wanted = wantedOn(saveAt);
  // A switch of account is no reason to stop; the account leaving this device is.
  const { id } = openScope();
  const had = hasKey(id);
  const gone = () => had && !hasKey(id);
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off';
  const reg = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  const { key } = await timed(async (signal) => (await (await fetch(`${relayHttp()}/push/key`, { signal })).json()) as { key: string });
  // The subscription is taken in turn too: a turning off that came before may still be stopping it.
  return inTurn(saveAt, async () => {
    if (gone() || !wanted()) return pushState();
    // The browser asks its push service, which can leave this hanging too.
    const sub = await timed(async () => (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(key) })));
    if (gone() || !wanted()) return pushState();
    const onRecord = load<string | null>(saveAt, null) === sub.endpoint;
    try {
      await tellRelay('POST', sub.endpoint, secret, sub.toJSON?.().keys);
    } catch (e) {
      // No answer is not "not received". An address already on record is left as it is (still on), or is
      // removed by the turning off that is waiting; any other one is taken back here.
      if (!onRecord) await takeBack(sub, saveAt, secret);
      throw e;
    }
    if (gone() || !wanted()) {
      await tellRelay('DELETE', sub.endpoint, secret).catch(() => undefined);
      return pushState();
    }
    save(saveAt, sub.endpoint);
    return 'on' as const;
  });
}

/** Removes a registration that may or may not have arrived. */
async function takeBack(sub: PushSubscription, saveAt: string, secret: Uint8Array) {
  try {
    await tellRelay('DELETE', sub.endpoint, secret);
  } catch {
    // The relay cannot be told: with no account using the address, stopping it ends the notifications.
    if (load<string | null>(saveAt, null) === null && !otherAccountsHave('push')) await sub.unsubscribe().catch(() => undefined);
  }
}

/**
 * When notifications are on, registers this device again on opening the app: the push
 * address can change, and devices that registered before the relay kept push keys get
 * the "message or call" notifications this way. No prompt is shown (permission is granted).
 */
export async function refreshPush(secret: Uint8Array) {
  if (pushState() !== 'on') return;
  try {
    await enablePush(secret);
  } catch {
    // Offline or the relay is busy: the old registration still works.
  }
}

/**
 * An account that is not open was removed from this device while it had notifications on.
 * Its key is not at hand to tell the relay, so the browser's subscription is replaced: the old
 * push address stops working (the relay forgets it when the push service says it is gone).
 * The open account registers the new address now; others with notifications on do so the
 * next time they are opened (refreshPush).
 */
export async function replaceSubscription(secret: Uint8Array | null, _id?: string) {
  if (!pushSupported()) return;
  const here = openScope();
  try {
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    await (await reg?.pushManager.getSubscription())?.unsubscribe();
  } catch {
    // No subscription: nothing to replace.
  }
  // `secret` is the key of the account open at the call: never registered for another one.
  if (secret && here.alive()) await refreshPush(secret);
}

/** Unregisters this device from the relay for this account, and stops the subscription when no account uses it. */
export async function disablePush(secret: Uint8Array): Promise<PushState> {
  const here = openScope();
  const saveAt = k('push');
  const endpoint = load<string | null>(saveAt, null);
  turnedOff(saveAt);
  remove(saveAt);
  return inTurn(saveAt, () => stopPush(secret, here, endpoint));
}

/** The part of turning off that waits for the relay and the browser. */
async function stopPush(secret: Uint8Array, here: ReturnType<typeof openScope>, endpoint: string | null): Promise<PushState> {
  let told = true;
  if (endpoint) await tellRelay('DELETE', endpoint, secret).catch(() => (told = false));
  try {
    const reg = await navigator.serviceWorker.getRegistration('/sw.js');
    const sub = await reg?.pushManager.getSubscription();
    // Another account on this browser still uses the same subscription: keep it. Unless the relay could not
    // be told (offline): then only stopping the address ends the notifications, and the relay forgets it when
    // the push service says it is gone. The other accounts register a new one when they are next opened.
    // After a switch of account the one now open may have registered this subscription already, and stopping
    // it would silence that account while it still shows "on". So it is stopped only when the relay could not
    // be told and no account here, the open one included, has notifications on; when the relay was told, it
    // is kept.
    const unused = () => !otherAccountsHave('push');
    const stop = here.alive() ? !told || unused() : !told && load<string | null>(k('push'), null) === null && unused();
    if (stop) await sub?.unsubscribe();
  } catch {
    // Already gone.
  }
  return pushState();
}

// The iPhone app's names (push.native.ts). The browser has nothing to do for them.
export const refreshPushState = async () => pushState();
export const watchPushToken = (_secret: Uint8Array): (() => void) | undefined => undefined;
export const installNotifications = () => {};
export const watchNotificationTaps = (_open: (accountId: string, tap: NotificationTap) => void): (() => void) | undefined => undefined;
export const watchShownNotifications = (): (() => void) | undefined => undefined;
