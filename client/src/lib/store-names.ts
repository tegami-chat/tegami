// How an account's storage names are made (shared by storage.ts and at-rest.ts).
// The first account keeps the names it always had ("tegami.messages" …); an account added
// later uses "tegami@<id>.messages" and so on.

export const FIRST_ACCOUNT = 'main';

/**
 * Thrown when work that began for one account is still running after the app moved to another
 * (lib/storage.ts, openScope). It must write nothing; the screen that asked for it is gone.
 */
export class ScopeClosed extends Error {
  constructor() {
    super('the account was switched');
    this.name = 'ScopeClosed';
  }
}
export function isScopeClosed(e: unknown): e is ScopeClosed {
  return e instanceof ScopeClosed;
}

/** What is kept on this device could not be read just now. It is there for all anyone knows: nothing may be written over it. */
export class StorageUnreadable extends Error {
  constructor(cause?: unknown) {
    super((cause as Error | undefined)?.message ?? 'storage could not be read', { cause });
    this.name = 'StorageUnreadable';
  }
}
/** The same for the device key (device-vault.ts): not "there is no key". */
export class DeviceKeyUnreadable extends StorageUnreadable {
  constructor(cause?: unknown) {
    super(cause);
    this.name = 'DeviceKeyUnreadable';
  }
}

// How long to wait before the second and the third try of a read that failed.
const READ_RETRY_MS = [100, 400];

/** A read, tried three times. Throws the last error: a failed read is not "nothing there". */
export async function readRetried<T>(read: () => T | Promise<T>): Promise<T> {
  for (const wait of READ_RETRY_MS) {
    try {
      return await read();
    } catch {
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return read();
}

/** The storage name of `name` for an account. */
export function keyFor(id: string, name: string) {
  return id === FIRST_ACCOUNT ? `tegami.${name}` : `tegami@${id}.${name}`;
}
