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
 * Moves a legacy key record under the device key. The old record goes only once the stored new one
 * opens to the same secret key; otherwise it stays and false is returned (tried again next time).
 */
export async function moveToDeviceVault(scope: Scope, secret: Uint8Array): Promise<boolean> {
  let wrote = false;
  try {
    const made = await createDeviceVault(secret as Uint8Array<ArrayBuffer>);
    wrote = true;
    saveKeyRecord(scope, 'device', made);
    const stored = load<DeviceVault | null>(scope.k('device'), null);
    const back = stored && (await openDeviceVault(stored));
    if (!back || back.length !== secret.length || back.some((b, i) => b !== secret[i])) throw new KeyNotSaved();
    scope.remove(scope.k('account'));
    return true;
  } catch {
    // Loading reads "device" first: one that does not open must not stay beside the old record.
    if (wrote) scope.remove(scope.k('device'));
    return false;
  }
}
