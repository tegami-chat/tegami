// Writing where an account's secret key is kept (vault, device vault, or the legacy record).
// save() keeps quiet when storage is full, so what must not be lost is read back.

import { createDeviceVault, openDeviceVault, type DeviceVault } from './device-vault';
import { load, rawOf, type Scope } from './storage';

/** The record of a secret key is not in storage as written. */
export class KeyNotSaved extends Error {
  constructor() {
    super('the key could not be saved on this device');
    this.name = 'KeyNotSaved';
  }
}

export function saveKeyRecord(scope: Scope, name: 'vault' | 'device' | 'account', value: unknown) {
  scope.check();
  const key = scope.k(name);
  scope.save(key, value);
  if (rawOf(key) !== JSON.stringify(value)) throw new KeyNotSaved();
}

/** Rewrites the vault an account has. When that does not take, the old one is put back and false is returned. */
export function rewriteVault(scope: Scope, next: unknown, prev: unknown): boolean {
  try {
    saveKeyRecord(scope, 'vault', next);
    return true;
  } catch (e) {
    if (!(e instanceof KeyNotSaved)) throw e;
    scope.save(scope.k('vault'), prev);
    return false;
  }
}

/**
 * rewriteVault, only while what is kept is still what this screen saw (the slot of watchKeySlot). What another
 * tab wrote for the same passkey is left as it is (false). Throws when the key there is another one, or gone.
 */
export function rewriteVaultIfUnchanged(scope: Scope, slot: { check(): void }, next: unknown, prev: { credentialId: string }): boolean {
  try {
    slot.check();
  } catch (e) {
    if (load<{ credentialId?: string } | null>(scope.k('vault'), null)?.credentialId === prev.credentialId) return false;
    throw e;
  }
  return rewriteVault(scope, next, prev);
}

/**
 * Moves the key from the old plain record to a device record. True once the old record is gone.
 * The old record goes only while the stored device record is the very one that was just seen to open
 * to this key, so whenever this stops, and with or without Web Locks, one record that opens is left.
 */
export async function moveToDeviceVault(scope: Scope, secret: Uint8Array): Promise<boolean> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return move(scope, secret);
  // One tab at a time for an account.
  try {
    return await locks.request(`tegami-device-key:${scope.id}`, () => move(scope, secret));
  } catch {
    return false;
  }
}

async function move(scope: Scope, secret: Uint8Array): Promise<boolean> {
  const hex = Array.from(secret, (b) => b.toString(16).padStart(2, '0')).join('');
  /** The old record is still there, and holds this very key. */
  const holds = () => scope.alive() && load<{ secretHex?: string } | null>(scope.k('account'), null)?.secretHex === hex;
  let written: string | null = null;
  try {
    if (!holds()) return false;
    if (rawOf(scope.k('device')) === null) {
      const made = await createDeviceVault(secret as Uint8Array<ArrayBuffer>);
      // No await between this look and the write: a record that is there by now is not replaced.
      if (holds() && rawOf(scope.k('device')) === null) {
        written = JSON.stringify(made);
        saveKeyRecord(scope, 'device', made);
      }
    }
    // Written just now, by another tab, or left by an earlier try: it counts only if it opens to this key.
    const stored = rawOf(scope.k('device'));
    if (stored === null) return false;
    const back = await openDeviceVault(JSON.parse(stored) as DeviceVault);
    if (back.length !== secret.length || back.some((b, i) => b !== secret[i])) throw new KeyNotSaved();
    if (!holds() || rawOf(scope.k('device')) !== stored) return false;
    scope.remove(scope.k('account'));
    return true;
  } catch {
    // Only what this call wrote is taken back, and only while the old record is still there.
    if (written !== null && holds() && rawOf(scope.k('device')) === written) scope.remove(scope.k('device'));
    return false;
  }
}
