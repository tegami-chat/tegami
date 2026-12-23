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

/** The storage name of `name` for an account. */
export function keyFor(id: string, name: string) {
  return id === FIRST_ACCOUNT ? `tegami.${name}` : `tegami@${id}.${name}`;
}
