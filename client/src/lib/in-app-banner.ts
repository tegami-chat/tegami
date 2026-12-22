// The pure parts of the in-app banner (components/in-app-banner.tsx): while the app is open, a message from
// another chat shows for a few seconds at the top of the screen. No React Native here, so
// test/in-app-banner.test.mjs runs it in Node.

/** The part of a message that choosing needs (lib/tegami.tsx Message). */
export type BannerMessage = { id: string; from: string; peer: string; at: number; got?: number; call?: unknown; notice?: true };

/** How far (ms) a message's own time may be from now: older letters and another device's sync stay quiet. */
export const BANNER_WINDOW_MS = 10 * 60_000;

/** How far (ms) the sender's clock may be behind: a message written before the app came to the front stays quiet. */
export const CLOCK_SLACK_MS = 60_000;

/**
 * `since`: when the app came to the front (ms), null while it is away. `liveFrom`: the first time the relay
 * had answered after that; only what arrives later is new to the person.
 */
export type Front = { since: number | null; liveFrom: number | null };

/** liveFrom after `syncedAt` changed: set once per time in front, so a reconnect does not move it. */
export function liveFromAfter(front: Front, syncedAt: number): number | null {
  if (front.since === null || front.liveFrom !== null) return front.liveFrom;
  return syncedAt >= front.since ? syncedAt : null;
}

/** The chat of a path, and whether it is the chat screen itself or its details. */
export function chatOfPath(path: string): { peer: string; info: boolean } | null {
  const m = /^\/chat\/([^/]+)(\/info)?\/?$/.exec(path);
  if (!m) return null;
  let peer = m[1];
  try {
    peer = decodeURIComponent(peer);
  } catch {
    // Not encoded after all.
  }
  return { peer, info: !!m[2] };
}

/** Where the person is: the address, the desktop layout, and which list the phone's トーク tab shows. */
export type BannerScreen = { path: string; wide: boolean; phoneList: 'chats' | 'friends' };

/** Whether the screen already shows what arrives in this chat. */
export function bannerHidden(peer: string, s: BannerScreen): boolean {
  // The desktop layout always has the chat list beside the screen.
  if (s.wide) return true;
  if (s.path === '/') return s.phoneList === 'chats';
  const chat = chatOfPath(s.path);
  return !!chat && !chat.info && chat.peer === peer;
}

/**
 * The one message to show: the newest that is from someone else, not blocked, not a notice or a call, received
 * after `liveFrom`, not written before `since` (on a bad connection the backlog can come after `liveFrom`),
 * within ten minutes of now, not dealt with before, and not on the screen already.
 */
export function pickBanner<M extends BannerMessage>(
  messages: M[],
  o: { me: string | null; blocked: string[]; since: number | null; liveFrom: number | null; now: number; done: ReadonlySet<string>; screen: BannerScreen },
): M | null {
  if (!o.me || o.since === null || o.liveFrom === null) return null;
  const skip = new Set(o.blocked);
  let best: M | null = null;
  for (const m of messages) {
    if (m.got === undefined || m.got <= o.liveFrom || o.done.has(m.id)) continue;
    if (m.from === o.me || m.notice || m.call || skip.has(m.peer) || skip.has(m.from)) continue;
    if (m.at * 1000 < o.since - CLOCK_SLACK_MS) continue;
    if (Math.abs(o.now - m.at * 1000) > BANNER_WINDOW_MS || bannerHidden(m.peer, o.screen)) continue;
    // Message times are whole seconds: among equals, the one received later.
    if (!best || m.at > best.at || (m.at === best.at && m.got >= best.got!)) best = m;
  }
  return best;
}
