// Notifications on the iPhone. The relay sends to Apple's push service (APNs) with this device's token and
// the account's own random tag; the notification carries only a fixed sentence and that tag (no name, no text).
// Only this device can tell which account a tag is for. Android is not supported yet.
// The web version is push.ts (Web Push); both export the same names.

import * as Notifications from 'expo-notifications';
import { AppState, Platform } from 'react-native';

import { accounts, hasKey } from './accounts';
import { accountForTag, kindOfNotification, normalizeToken, notificationTimeMs, parseSaved, planRegistration, shownWhileOpen, stateFromPermission, tagOfNotification, type NotificationTap, type SavedPush } from './push-core';
import { inTurn, timed, turnedOff, wantedOn } from './push-order';
import { relayHttp, signedFetch } from './relay-http';
import { k, keyFor, load, openScope, remove, save } from './storage';

export type PushState = 'on' | 'off' | 'denied' | 'needs-home-screen' | 'unsupported';

export const pushSupported = () => Platform.OS === 'ios';

/** The web's service worker; nothing here. */
export function registerServiceWorker() {}

const saved = (id?: string) => parseSaved(load<unknown>(id ? keyFor(id, 'push') : k('push'), null));

/** Without asking iOS: on when this account has a registration. refreshPushState() corrects it with the permission. */
export function pushState(): PushState {
  if (!pushSupported()) return 'unsupported';
  return saved() ? 'on' : 'off';
}

/** The state as iOS says it now (the person may have turned notifications off in Settings). */
export async function refreshPushState(): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  try {
    const p = await Notifications.getPermissionsAsync();
    return stateFromPermission(p.granted, p.status, !!saved());
  } catch {
    return pushState();
  }
}

async function tellRelay(method: 'POST' | 'DELETE', pair: SavedPush, secret?: Uint8Array) {
  const body = JSON.stringify({ apns: pair.token, tag: pair.tag });
  // A removal needs no signature: the relay accepts it from whoever knows the address and tag together.
  const res = await timed((signal) =>
    secret ? signedFetch(method, '/push', body, secret, {}, signal) : fetch(`${relayHttp()}/push`, { method, headers: { 'Content-Type': 'application/json' }, body, signal }),
  );
  if (!res.ok) throw new Error(`relay said ${res.status}`);
}

/** Registers this device for the open account with the token now in use, and removes an older pair. */
async function register(secret: Uint8Array, given?: unknown, stillWanted?: () => boolean) {
  // The open account can change while this waits: keep to the one it started for.
  const key = k('push');
  // Turning them off after the caller started gives this one up.
  const wanted = stillWanted ?? wantedOn(key);
  const { id } = openScope();
  const had = hasKey(id);
  const gone = () => had && !hasKey(id);
  const token = normalizeToken(given ?? (await Notifications.getDevicePushTokenAsync()).data);
  if (!token) throw new Error('no push token');
  await inTurn(key, async () => {
    if (gone() || !wanted()) return;
    const before = parseSaved(load<unknown>(key, null));
    const plan = planRegistration(before, token);
    try {
      await tellRelay('POST', plan.next, secret);
    } catch (e) {
      // No answer is not "not received". The pair already on record is left as it is (still on), or is
      // removed by the turning off that is waiting; any other one is removed here, later if need be.
      if (before?.tag !== plan.next.tag || before.token !== plan.next.token) await forget(plan.next);
      throw e;
    }
    // Turned off (or the account removed) meanwhile: undo.
    if (gone() || !wanted()) return forget(plan.next);
    save(key, plan.next);
    // An earlier try may have left this pair to be removed: it is in use now.
    save(GONE, others(plan.next));
    if (plan.stale) await forget(plan.stale);
  });
}

// Pairs the relay could not be told to remove (offline): kept for the whole device, tried again later.
const GONE = 'tegami.pushGone';
const gone = () => load<unknown[]>(GONE, []).map(parseSaved).filter((p): p is SavedPush => !!p);

const others = (pair: SavedPush) => gone().filter((p) => p.tag !== pair.tag || p.token !== pair.token);
const keep = (pair: SavedPush) => save(GONE, [...others(pair), pair]);

/** Removes a pair from the relay, or keeps it to try again. */
async function forget(pair: SavedPush) {
  keep(pair);
  try {
    await tellRelay('DELETE', pair);
    save(GONE, others(pair));
  } catch {
    // Offline or the relay is busy: it stays on the list.
  }
}
async function forgetLeftovers() {
  for (const pair of gone()) await forget(pair);
}

/** Asks for permission, then registers this device with the relay. */
export async function enablePush(secret: Uint8Array): Promise<PushState> {
  if (!pushSupported()) return 'unsupported';
  const here = openScope();
  const wanted = wantedOn(k('push'));
  const p = await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true, allowBadge: false } });
  if (!p.granted) return p.status === 'denied' ? 'denied' : 'off';
  // register() takes the open account's name: not for `secret` after a switch.
  if (!here.alive()) return pushState();
  await register(secret, undefined, wanted);
  return wanted() ? 'on' : pushState();
}

/** Opening an account with notifications on: register again with today's token. No prompt (permission is already there). */
export async function refreshPush(secret: Uint8Array) {
  if (!saved()) return;
  const here = openScope();
  const wanted = wantedOn(k('push'));
  try {
    if (!(await Notifications.getPermissionsAsync()).granted || !here.alive()) return;
    await register(secret, undefined, wanted);
  } catch {
    // Offline or the relay is busy: the old registration still works.
  }
}

/** The token can change while the app runs: register the open account again. Returns the stop function. */
export function watchPushToken(secret: Uint8Array) {
  if (!pushSupported()) return undefined;
  // Asking iOS for the token also calls this listener, so it uses the token it is given and never asks again
  // (that would loop), and does nothing when the token is the one already registered.
  const sub = Notifications.addPushTokenListener((t) => {
    const old = saved();
    if (old && normalizeToken(t.data) !== old.token) void register(secret, t.data).catch(() => undefined);
  });
  return () => sub.remove();
}

/** An account that is not open leaves this device: its pair is removed from the relay (later, if offline). */
export async function replaceSubscription(_secret: Uint8Array | null, id?: string) {
  const pair = id ? saved(id) : null;
  if (pair) await forget(pair);
}

/** Turns notifications off for the open account here. */
export async function disablePush(_secret: Uint8Array): Promise<PushState> {
  const key = k('push');
  const pair = saved();
  turnedOff(key);
  remove(key);
  if (pair) {
    // On the list at once: the removal may have to wait, and the app can be closed meanwhile.
    keep(pair);
    await inTurn(key, () => forget(pair));
  }
  return pushState();
}

// ---------- receiving ----------

let installed = false;
const handled = new Set<string>();

/** While the app is open, the open account's notifications are not shown (another account's are). Call once at start. */
export function installNotifications() {
  if (!pushSupported() || installed) return;
  installed = true;
  Notifications.setNotificationHandler({
    handleNotification: async (n) => {
      const show = shownWhileOpen(tagOfNotification(n), saved()?.tag ?? null);
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}

/** A tap on a notification, also the one that started the app: tells which account it is for, and when it was sent and of what kind. Returns the stop function. */
export function watchNotificationTaps(open: (accountId: string, tap: NotificationTap) => void) {
  if (!pushSupported()) return undefined;
  const take = (r: Notifications.NotificationResponse | null) => {
    if (!r || r.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const key = `${r.notification.request.identifier}@${r.notification.date}`;
    if (handled.has(key)) return;
    handled.add(key);
    const id = accountForTag(
      tagOfNotification(r.notification),
      accounts().list.map((a) => ({ id: a.id, saved: saved(a.id) })),
    );
    if (id) open(id, { at: notificationTimeMs(r.notification.date), kind: kindOfNotification(r.notification) });
  };
  take(Notifications.getLastNotificationResponse());
  const sub = Notifications.addNotificationResponseReceivedListener(take);
  return () => sub.remove();
}

async function clearShown() {
  const mine = saved()?.tag;
  if (!mine) return;
  try {
    for (const n of await Notifications.getPresentedNotificationsAsync()) {
      if (tagOfNotification(n) === mine) await Notifications.dismissNotificationAsync(n.request.identifier);
    }
  } catch {
    // Notification center unavailable: they stay.
  }
}

/** Removes the open account's delivered notifications now and whenever the app comes to the front. Returns the stop function. */
export function watchShownNotifications() {
  if (!pushSupported()) return undefined;
  const run = () => {
    void clearShown();
    void forgetLeftovers();
  };
  run();
  const sub = AppState.addEventListener('change', (s) => s === 'active' && run());
  return () => sub.remove();
}
