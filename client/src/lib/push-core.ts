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
