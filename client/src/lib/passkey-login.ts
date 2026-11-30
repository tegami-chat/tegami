// Logging in again with a passkey (browser).
//
// The recovery code is wrapped with a key that only this passkey can produce (its second PRF
// output), and the wrapped code is kept on the relay under a slot id from the same output.
// Whoever holds the passkey can find the slot, unwrap the code and restore the account from the
// backup; the relay holds only ciphertext it cannot open, under an id it cannot link to anyone.

import { getPublicKey } from 'nostr-tools/pure';

import { getWrap, hex, hkdf, normalizeCode, restoreFromCode, type RecoveryKeys } from './recovery';
import { bundleSecret, type Bundle } from './transfer';
import { fromB64u, toB64u } from './vault';

const enc = new TextEncoder();
const SALT = 'tegami/recovery-wrap/v1';

export type Slot = { slotId: string; wrapKey: Uint8Array<ArrayBuffer> };

/** The slot id (where the wrapped code lives) and the key that wraps it, both from the passkey's second PRF output. */
export async function slotFor(prf2: ArrayBuffer): Promise<Slot> {
  const slotId = hex(await hkdf(prf2, SALT, 'slot id'));
  const wrapKey = await hkdf(prf2, SALT, 'wrap key');
  return { slotId, wrapKey };
}

const aes = (key: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);

/** Wraps the recovery code (28 symbols). The slot id is bound in as additional data. */
export async function wrapCode(code: string, slot: Slot): Promise<string> {
  const norm = normalizeCode(code);
  if (!norm) throw new Error('not a recovery code');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(slot.slotId) }, await aes(slot.wrapKey), enc.encode(norm));
  return JSON.stringify({ v: 1, iv: toB64u(iv), ct: toB64u(ct) });
}

/** Opens a wrapped code. Null when it does not open (wrong passkey, damaged, unknown format). */
export async function unwrapCode(body: string, slot: Slot): Promise<string | null> {
  try {
    const { v, iv, ct } = JSON.parse(body) as { v: number; iv: string; ct: string };
    if (v !== 1) return null;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(iv), additionalData: enc.encode(slot.slotId) }, await aes(slot.wrapKey), fromB64u(ct));
    return normalizeCode(new TextDecoder().decode(pt));
  } catch {
    return null;
  }
}

export type LoginResult = { ok: true; bundle: Bundle; keys: RecoveryKeys } | { ok: false; reason: 'no-wrap' | 'bad-wrap' | 'no-backup' | 'network' };

/** From this passkey's second PRF output to the restored account. */
export async function restoreWithPasskey(prf2: ArrayBuffer | undefined): Promise<LoginResult> {
  if (!prf2) return { ok: false, reason: 'no-wrap' };
  const slot = await slotFor(prf2);
  let body: string | null;
  try {
    body = await getWrap(slot.slotId);
  } catch {
    return { ok: false, reason: 'network' };
  }
  if (!body) return { ok: false, reason: 'no-wrap' };
  const code = await unwrapCode(body, slot);
  if (!code) return { ok: false, reason: 'bad-wrap' };
  try {
    const r = await restoreFromCode(code);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message).startsWith('network') ? 'network' : 'no-backup' };
  }
}

/** True when the backup opened by this code belongs to this account (its key is the account's). */
export function backupIsMine(bundle: Bundle, me: string): boolean {
  try {
    return getPublicKey(bundleSecret(bundle)) === me;
  } catch {
    return false;
  }
}
