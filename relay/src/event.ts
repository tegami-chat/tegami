import type { NostrEvent } from 'nostr-tools/pure';

/** The shape of an event, checked before any field is touched. It says nothing about the id or the signature. */
export function isEvent(x: unknown): x is NostrEvent {
  if (!x || typeof x !== 'object') return false;
  const e = x as Record<string, unknown>;
  return (
    ['id', 'pubkey', 'sig', 'content'].every((k) => typeof e[k] === 'string') &&
    Number.isInteger(e.kind) &&
    Number.isInteger(e.created_at) &&
    Array.isArray(e.tags) &&
    e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))
  );
}
