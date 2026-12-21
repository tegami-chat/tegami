// The pure parts of iPhone notifications (lib/push.native.ts): the saved pair, the choice of
// what to register, and finding the account a notification is for. No React Native here, so
// test/push-core.test.mjs runs it in Node.

/** What one account keeps under its "push" name: the device's APNs token and the account's own tag. */
export type SavedPush = { token: string; tag: string };

const HEX = /^[0-9a-f]+$/;

/** The saved pair, or null for anything else (nothing saved, or the web's address text). */
export function parseSaved(v: unknown): SavedPush | null {
  if (!v || typeof v !== 'object') return null;
  const { token, tag } = v as Record<string, unknown>;
  return typeof token === 'string' && token && typeof tag === 'string' && /^[0-9a-f]{32}$/.test(tag) ? { token, tag } : null;
}

/** The APNs token as the relay wants it: lower-case hex. Null when it is not hex. */
export function normalizeToken(data: unknown): string | null {
  const t = typeof data === 'string' ? data.trim().toLowerCase() : '';
  return t && HEX.test(t) ? t : null;
}

/** A random tag: 16 bytes as 32 hex characters. */
export function newTag(fill: (bytes: Uint8Array<ArrayBuffer>) => void = (b) => globalThis.crypto.getRandomValues(b)): string {
  const b = new Uint8Array(16);
  fill(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * What to tell the relay for this account now: the tag stays the same for the account (a new one only the
 * first time), and a pair saved with another token is to be removed once the new one is registered.
 */
export function planRegistration(saved: SavedPush | null, token: string, fresh: () => string = newTag) {
  const tag = saved?.tag ?? fresh();
  return { next: { token, tag } as SavedPush, stale: saved && saved.token !== token ? saved : null };
}

/** The tag a notification carries ("a" in the payload; iOS puts it in the push trigger's payload). */
export function tagOfNotification(n: { request?: { trigger?: unknown; content?: { data?: unknown } } } | null | undefined): string | null {
  const trigger = n?.request?.trigger as { payload?: Record<string, unknown> } | undefined;
  const a = trigger?.payload?.a ?? (n?.request?.content?.data as Record<string, unknown> | undefined)?.a;
  return typeof a === 'string' && /^[0-9a-f]{32}$/.test(a) ? a : null;
}

/** The account (local id) a tag belongs to on this device, or null for a tag nobody here knows. */
export function accountForTag(tag: string | null, entries: { id: string; saved: SavedPush | null }[]): string | null {
  if (!tag) return null;
  return entries.find((e) => e.saved?.tag === tag)?.id ?? null;
}

/** While the app is open, a notification for the account that is open stays quiet; another account's is shown. */
export function shownWhileOpen(tag: string | null, openTag: string | null) {
  return !(tag && openTag && tag === openTag);
}

/** The state to show from what iOS says, with whether this account has a saved registration. */
export function stateFromPermission(granted: boolean, status: 'granted' | 'denied' | 'undetermined', saved: boolean): 'on' | 'off' | 'denied' {
  if (granted) return saved ? 'on' : 'off';
  return saved || status === 'denied' ? 'denied' : 'off';
}

/** What a tap on a notification tells: when it was sent (ms) and whether it was a message or a call. */
export type NotificationTap = { at: number; kind: 'message' | 'call' };

/**
 * When the notification was sent, in ms. iOS gives seconds (Swift's timeIntervalSince1970, which
 * expo-notifications passes on as it is); a value below 1e11 is taken as seconds. Anything else: now.
 */
export function notificationTimeMs(date: unknown, now = Date.now()): number {
  if (typeof date !== 'number' || !Number.isFinite(date) || date <= 0) return now;
  return date < 1e11 ? Math.round(date * 1000) : date;
}

/** A call notification says 着信; a message notification says メッセージ. Not told: a message. */
export function kindOfNotification(n: { request?: { content?: { body?: unknown } } } | null | undefined): 'message' | 'call' {
  const body = n?.request?.content?.body;
  return typeof body === 'string' && body.includes('着信') ? 'call' : 'message';
}

/** The part of a message that choosing a chat needs (lib/tegami.tsx Message). */
export type PickMessage = { from: string; peer: string; at: number; got?: number; call?: { result: string }; notice?: true };

/** How near (ms) a message's own time must be to the notification's to count as the one it was for. */
export const PICK_WINDOW_MS = 10_000;

/**
 * The chat a notification was for, chosen on this device from the messages (the notification itself says nothing
 * about the sender). Only messages from others, not blocked, not notices; for a call only missed-call records, for a
 * message no call records. A message whose time is within 10 s of the notification's matches, the nearest first.
 * Once caught up with the relay, a message notification also falls back to the unread message nearest in time
 * (the sender's clock may be wrong). A call has no fallback. Null: no chat yet.
 */
export function pickChat(
  tap: NotificationTap,
  messages: PickMessage[],
  o: { me: string | null; blocked: string[]; readAt: Record<string, number>; setupAt: number; caughtUp: boolean },
): string | null {
  if (!o.me) return null;
  const skip = new Set(o.blocked);
  let near: { peer: string; d: number } | null = null;
  let unread: { peer: string; d: number } | null = null;
  for (const m of messages) {
    if (m.from === o.me || m.notice || skip.has(m.peer) || skip.has(m.from)) continue;
    if (tap.kind === 'call' ? m.call?.result !== 'missed' : m.call) continue;
    const d = Math.abs(m.at * 1000 - tap.at);
    if (d <= PICK_WINDOW_MS && (!near || d < near.d)) near = { peer: m.peer, d };
    const isUnread = m.at >= o.setupAt && (m.got ?? m.at * 1000) > (o.readAt[m.peer] ?? 0);
    if (isUnread && (!unread || d < unread.d)) unread = { peer: m.peer, d };
  }
  if (near) return near.peer;
  return o.caughtUp && tap.kind === 'message' && unread ? unread.peer : null;
}
