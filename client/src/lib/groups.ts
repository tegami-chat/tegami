// Groups that keep going when their members change (Tegami's own addition to NIP-17).
//
// NIP-17 has no group id: a chat is the set of people in its p tags, so adding or removing
// someone starts a new chat. A Tegami group has a fixed random id (`gid`) instead:
// - Every chat message carries ["tegami-group", <gid>] next to the usual p tags (the people in
//   the group now). Other NIP-17 apps ignore the tag and still see the p tags, so to them a
//   change of members is a new chat, as before.
// - Every change (create, add, remove, leave, rename, picture, admins) is a rumor of its own
//   kind (GROUP_KIND) holding the whole new state. It is sealed and gift-wrapped like a
//   message, once for each person in the group before and after the change (and my devices),
//   so the relay sees only envelopes.
// - Who made a change is known for sure: the seal is signed by its author and nostr-tools checks
//   that the rumor's pubkey is the seal's. Each device checks the change against the state it
//   already has: in a group with admins only an admin may change it, in a neutral group any
//   member may. Anyone may leave. A device that does not have the group yet (someone was just
//   added) accepts the state only from a friend (or me) who is an admin in that state.
// - Someone added later never gets the earlier messages: those were sealed only for the people
//   in the group at the time. The app also ignores messages older than the state that added me.

import type { FileRef } from './files';
import type { Contact, Group, Message } from './tegami';

/** Rumor kind for a group's state (Tegami's own, not a standard NIP). */
export const GROUP_KIND = 10103;
/** The tag that ties a chat message to its group: ["tegami-group", <gid>]. */
export const GROUP_TAG = 'tegami-group';
export const MAX_GROUP_MEMBERS = 100;
const NAME_MAX = 60;

export type GroupMode = 'admin' | 'open';
export type GroupOp = 'create' | 'add' | 'remove' | 'leave' | 'rename' | 'icon' | 'admin';

/** The whole state of a group after one change. members: everyone, the author included. */
export type GroupState = {
  gid: string;
  name: string;
  avatar: FileRef | null;
  members: string[];
  admins: string[];
  mode: GroupMode;
  op: GroupOp;
};

/** What changed, for the line the chat shows. */
export type GroupChange = { op: GroupOp; by: string; added: string[]; removed: string[]; admins: string[]; name: string };

const HEX64 = /^[0-9a-f]{64}$/;
const GID = /^[0-9a-f]{32}$/;
const OPS: GroupOp[] = ['create', 'add', 'remove', 'leave', 'rename', 'icon', 'admin'];

/** A new random group id. */
export function newGid() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** The chat id of a Tegami group (`g-<gid>`). Old NIP-17 groups keep `<pubkey>,<pubkey>…`. */
export function groupRoom(gid: string) {
  return `g-${gid}`;
}
export function gidOf(room: string): string | null {
  const gid = room.startsWith('g-') ? room.slice(2) : '';
  return GID.test(gid) ? gid : null;
}
/** The group id of a rumor, from its tegami-group tag. */
export function groupTagOf(tags: string[][]): string | null {
  const gid = tags.find((t) => t[0] === GROUP_TAG)?.[1] ?? '';
  return GID.test(gid) ? gid : null;
}

const uniq = (xs: string[]) => [...new Set(xs)];

/** Reads a state rumor's content. null when it is not a well-formed state. */
export function parseGroupState(content: string, validAvatar: (x: unknown) => FileRef | null): GroupState | null {
  let d: Record<string, unknown>;
  try {
    d = JSON.parse(content);
  } catch {
    return null;
  }
  if (!d || typeof d !== 'object') return null;
  const { gid, name, members, admins, mode, op } = d;
  if (typeof gid !== 'string' || !GID.test(gid)) return null;
  if (typeof name !== 'string') return null;
  if (mode !== 'admin' && mode !== 'open') return null;
  if (typeof op !== 'string' || !OPS.includes(op as GroupOp)) return null;
  if (!Array.isArray(members) || !members.every((m) => typeof m === 'string' && HEX64.test(m))) return null;
  if (!Array.isArray(admins) || !admins.every((m) => typeof m === 'string' && HEX64.test(m))) return null;
  const all = uniq(members as string[]);
  if (!all.length || all.length > MAX_GROUP_MEMBERS) return null;
  const avatar = d.avatar == null ? null : validAvatar(d.avatar);
  if (d.avatar != null && !avatar) return null;
  return {
    gid,
    name: name.slice(0, NAME_MAX),
    avatar,
    members: all,
    admins: uniq(admins as string[]).filter((a) => all.includes(a)),
    mode,
    op: op as GroupOp,
  };
}

/** Everyone in a group I know, me included unless I am no longer in it. */
export function everyone(g: Group, me: string) {
  return g.left ? g.members : uniq([...g.members, me]);
}

/** Whether I may add, remove, rename or change the picture (a neutral group: any member). */
export function canManage(g: Group, me: string) {
  if (!g.gid || g.left) return false;
  return g.mode !== 'admin' || (g.admins ?? []).includes(me);
}

/** The state to send after a change made by me. */
export function stateOf(g: Group, me: string, op: GroupOp): GroupState {
  return {
    gid: g.gid!,
    name: g.name,
    avatar: g.avatar ?? null,
    members: everyone(g, me),
    admins: g.mode === 'admin' ? (g.admins ?? []) : [],
    mode: g.mode ?? 'open',
    op,
  };
}

const newer = (at: number, id: string, g: Group) => at > (g.v ?? 0) || (at === (g.v ?? 0) && id > (g.vid ?? ''));

/**
 * Applies a state written by `author` at `at` (rumor id `id`) to the group I have (`prev`).
 * Returns the group as it is now and what changed, or null when the change is not allowed
 * (older than what I have, from someone not in the group, from a non-admin in a group with
 * admins, or a new group from a stranger).
 */
export function applyGroupState(
  prev: Group | undefined,
  s: GroupState,
  author: string,
  at: number,
  id: string,
  me: string,
  isFriend: (pubkey: string) => boolean,
): { group: Group; change: GroupChange } | null {
  let members: string[];
  let admins: string[];
  let mode: GroupMode;
  let name = s.name;
  let avatar = s.avatar;
  const before = prev ? everyone(prev, me) : [];
  if (prev) {
    if (prev.gid !== s.gid || !newer(at, id, prev)) return null;
    if (!before.includes(author)) return null;
    mode = prev.mode ?? 'open';
    if (s.op === 'leave') {
      // Leaving takes only the author out; nothing else in the state is read.
      members = before.filter((m) => m !== author);
      admins = (prev.admins ?? []).filter((a) => a !== author);
      name = prev.name;
      avatar = prev.avatar ?? null;
    } else {
      if (mode === 'admin' && !(prev.admins ?? []).includes(author)) return null;
      if (!s.members.includes(author)) return null; // taking oneself out is leaving
      members = s.members;
      admins = mode === 'admin' ? s.admins : [];
    }
  } else {
    // A group new to me: I must be in it, and it must come from me (my other device) or a friend.
    if (s.op === 'leave' || !s.members.includes(me) || !s.members.includes(author)) return null;
    if (author !== me && !isFriend(author)) return null;
    mode = s.mode;
    if (mode === 'admin' && !s.admins.includes(author)) return null;
    members = s.members;
    admins = mode === 'admin' ? s.admins : [];
  }
  // A group with admins never ends up without one: the first remaining member (by key) takes over.
  if (mode === 'admin' && !admins.length && members.length) admins = [[...members].sort()[0]];
  // Someone just added does not know who was there before: from where they stand, they were added.
  const added = prev || s.op === 'create' ? members.filter((m) => !before.includes(m)) : [me];
  const removed = before.filter((m) => !members.includes(m));
  const past = uniq([...(prev?.past ?? []), ...removed]).filter((m) => !members.includes(m));
  const inGroup = members.includes(me);
  const group: Group = {
    id: groupRoom(s.gid),
    gid: s.gid,
    name,
    members: members.filter((m) => m !== me),
    mode,
    admins,
    v: at,
    vid: id,
    // Messages older than the change that added me are not mine to read.
    since: prev && prev.since !== undefined && !added.includes(me) ? prev.since : at,
    ...(avatar ? { avatar } : {}),
    ...(past.length ? { past } : {}),
    ...(inGroup ? {} : { left: true as const }),
  };
  const newAdmins = admins.filter((a) => !(prev?.admins ?? []).includes(a));
  return { group, change: { op: s.op, by: author, added, removed, admins: newAdmins, name } };
}

/**
 * An older state that put me in the group, arriving after a newer one (a device that was away
 * gets them in any order): the time I joined moves back to it. Returns that time, or null.
 */
export function earlierJoin(prev: Group | undefined, s: GroupState, author: string, at: number, me: string): number | null {
  if (!prev || prev.gid !== s.gid || prev.left || !s.members.includes(me)) return null;
  if (at >= (prev.since ?? 0) || !everyone(prev, me).includes(author)) return null;
  if (prev.mode === 'admin' && !(prev.admins ?? []).includes(author)) return null;
  return at;
}

/**
 * Whether a chat message from `author` written at `at` belongs in the group: from a member, or
 * from someone who has since left but wrote it before that, and never older than when I joined.
 */
export function acceptsMessage(g: Group, author: string, at: number, me: string) {
  if (g.since !== undefined && at < g.since) return false;
  if (author === me || g.members.includes(author)) return true;
  return !!g.past?.includes(author) && at <= (g.v ?? 0);
}

/** The line a chat shows for a change (LINE's wording). */
export function changeText(c: GroupChange, nameOf: (pubkey: string) => string) {
  const by = nameOf(c.by);
  const list = (xs: string[]) => xs.map(nameOf).join('、');
  switch (c.op) {
    case 'create':
      return `${by}がグループを作りました。`;
    case 'leave':
      return `${by}が退会しました。`;
    case 'rename':
      return `${by}がグループ名を「${c.name}」に変更しました。`;
    case 'icon':
      return `${by}がグループのアイコンを変更しました。`;
    case 'admin':
      return `${by}が${list(c.admins)}を管理者にしました。`;
    default: {
      const parts: string[] = [];
      if (c.added.length) parts.push(`${by}が${list(c.added)}をグループに追加しました。`);
      if (c.removed.length) parts.push(`${by}が${list(c.removed)}をグループから削除しました。`);
      return parts.join('\n') || `${by}がグループを変更しました。`;
    }
  }
}

export type StateRumor = { id: string; pubkey: string; created_at: number; content: string };
/** The records a state is judged against. */
type Records = { me: string; groups: Group[]; contacts: Contact[]; cleared: Record<string, number> };
type ValidAvatar = (x: unknown) => FileRef | null;

/**
 * What a group state means for these records. null: not a state, or older than the cleared chat. done: the
 * group after it; otherwise since: the time I joined, when this older state moves it back.
 */
export function judgeGroupState(rumor: StateRumor, to: Records, validAvatar: ValidAvatar) {
  const st = parseGroupState(rumor.content, validAvatar);
  if (!st) return null;
  const room = groupRoom(st.gid);
  if (rumor.created_at <= (to.cleared[room] ?? 0)) return null;
  const prev = to.groups.find((g) => g.id === room);
  const isFriend = (pk: string) => to.contacts.some((c) => c.pubkey === pk);
  const done = applyGroupState(prev, st, rumor.pubkey, rumor.created_at, rumor.id, to.me, isFriend);
  return { room, prev, done, since: done ? null : earlierJoin(prev, st, rumor.pubkey, rumor.created_at, to.me) };
}

/**
 * A state of mine that says I left (on another device): the group to take out, or null when there is none or
 * it has changed since. undefined: any other state.
 */
export function leftElsewhere(rumor: StateRumor, me: string, groups: Group[], validAvatar: ValidAvatar): Group | null | undefined {
  const st = rumor.pubkey === me ? parseGroupState(rumor.content, validAvatar) : null;
  if (st?.op !== 'leave') return undefined;
  const g = groups.find((x) => x.gid === st.gid);
  return g && rumor.created_at > (g.v ?? 0) ? g : null;
}

/** A group with my key written as another one (a move), where a group names me. */
export function rekeyed(g: Group, from: string, to: string): Group {
  const swap = (xs: string[]) => xs.map((x) => (x === from ? to : x));
  return { ...g, ...(g.admins ? { admins: swap(g.admins) } : {}), ...(g.past ? { past: swap(g.past) } : {}) };
}

/**
 * The group states left in the old key's mailbox during a move, applied to the new account's groups, oldest
 * first. They are judged as the old key, the one they were written to. Those taken are removed from `held`.
 */
export function readMovedStates<R extends StateRumor & { kind: number }, T extends Records>(
  held: Map<string, { rumor: R; open: boolean }>,
  env: {
    reader(): T;
    accept(rumor: R, open: boolean, to: T): boolean;
    validAvatar: ValidAvatar;
    nameOf(pubkey: string): string;
    /**
     * I left this group on another device, at `at`. Without `at`: it stays left, so cleared up to now, or to
     * `leftAt`, the time of the leaving, when that is later.
     */
    drop(g: Group, at?: number, leftAt?: number): void;
    keep(g: Group): void;
    /** The line a chat shows for a change. */
    line(message: Message, group: Group): void;
  },
) {
  const gone = new Map<string, { g: Group; at: number }>();
  const states = [...held].filter(([, h]) => h.rumor.kind === GROUP_KIND).sort(([, a], [, b]) => a.rumor.created_at - b.rumor.created_at || (a.rumor.id < b.rumor.id ? -1 : 1));
  for (const [wrapId, { rumor, open }] of states) {
    const to = env.reader();
    if (!env.accept(rumor, open, to)) continue;
    const left = leftElsewhere(rumor, to.me, to.groups, env.validAvatar);
    if (left !== undefined) {
      if (left) {
        env.drop(left, rumor.created_at);
        gone.set(left.id, { g: left, at: rumor.created_at });
        held.delete(wrapId);
      }
      continue;
    }
    const judged = judgeGroupState(rumor, to, env.validAvatar);
    if (!judged) continue;
    const { room, prev, done, since } = judged;
    if (!done) {
      if (prev && since !== null) env.keep({ ...prev, since });
      // A group not known yet: an earlier state of it may still come.
      if (prev) held.delete(wrapId);
      continue;
    }
    held.delete(wrapId);
    const text = changeText(done.change, env.nameOf);
    const group = { ...done.group, note: text };
    // Kept under the old key, like the groups that did not change: the friends' devices still name that one.
    env.keep(group);
    env.line({ id: rumor.id, from: rumor.pubkey, peer: room, text, at: rumor.created_at, notice: true }, group);
  }
  // Cleared only up to the leaving while I might have been added again: what is not back stays cleared.
  for (const [room, { g, at }] of gone) if (!env.reader().groups.some((x) => x.id === room)) env.drop(g, undefined, at);
}

/**
 * How far a chat is cleared when it is deleted here: up to now, and never back from an earlier clear. A time
 * ahead of now is not taken, or what is sent afterwards would be cleared too: what carries one goes by its id
 * (`aheadOf`). With `until` (a group left at that time, read later) it goes no further than that.
 * `leftAt`: the chat goes because I left the group, at that time. It is taken even when ahead of now, or a
 * state of the group older than my leaving would bring the group back.
 */
export function clearedUpTo(messages: { peer: string; at: number }[], room: string, cleared: Record<string, number>, until?: number, leftAt = 0) {
  if (until !== undefined) return Math.max(cleared[room] ?? 0, until);
  return Math.max(cleared[room] ?? 0, Math.floor(Date.now() / 1000), leftAt);
}

/**
 * The time of my leaving, for clearedUpTo, when the chat of `g` is deleted: a group I was taken out of keeps
 * the version that did it, which may be ahead of now, unless the time given is later.
 */
export function leftTime(g: Group | undefined, leftAt?: number) {
  return g?.left ? Math.max(g.v ?? 0, leftAt ?? 0) : leftAt;
}

/** The messages of a chat that are later than the time it is cleared up to. */
export function aheadOf(messages: { id: string; peer: string; at: number }[], room: string, upTo: number) {
  return messages.filter((m) => m.peer === room && m.at > upTo).map((m) => m.id);
}

/**
 * The time on a message I send: `at`, or now. When the chat is cleared up to now or later, one that is not
 * after that time would be gone at the next start: then it is one second after the clear and after my own
 * messages there (two of the same words must not be one message), unless that is over a day ahead.
 */
export function sendTime(
  messages: { from?: string; peer: string; at: number }[],
  peer: string,
  cleared: Record<string, number>,
  me: string,
  at?: number,
) {
  const now = Math.floor(Date.now() / 1000);
  const want = at ?? now;
  const gone = cleared[peer] ?? 0;
  if (now > gone || want > gone) return want;
  let last = gone;
  for (const m of messages) if (m.peer === peer && (m.from ?? me) === me) last = Math.max(last, m.at);
  return last + 1 > now + 86400 ? want : last + 1;
}
