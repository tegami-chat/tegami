// Protects the Nostr secret key with a passkey (WebAuthn PRF extension).
//
// The passkey produces the same 32 secret bytes every time it is used with the
// same salt. We turn those bytes into an AES-GCM key and encrypt the Nostr key
// with it. Only the encrypted key is stored, so neither this device's storage
// nor Tegami can read it without the passkey.
//
// TODO(native): iOS and Android need a native passkey module.
// Getting the key back after losing every device: recovery.ts (a recovery code the person keeps).
// Logging in again with the passkey: passkey-login.ts (the recovery code, wrapped with a key from the passkey).

import { aaguidToKeep } from './passkey-stores';

export type Vault = {
  v: 1;
  credentialId: string; // base64url
  iv: string; // base64url
  ciphertext: string; // base64url
  userId?: string; // the passkey's user handle, base64url (used to rename the passkey; absent on older vaults)
  aaguid?: string; // where the passkey is kept, as the UUID it reported when made, or 'unknown' (lib/passkey-stores.ts; absent on older vaults)
  attachment?: Attachment; // where the passkey sat when last used (read from an unlock: an assertion carries no AAGUID); absent until the first unlock after this was added
};

export type Attachment = 'platform' | 'cross-platform';

export class PasskeyUnsupportedError extends Error {}

const PRF_SALT = new TextEncoder().encode('tegami/nostr-key/v1');
const HKDF_INFO = new TextEncoder().encode('tegami vault aes-gcm');

export function toB64u(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64u(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function random(n: number) {
  return crypto.getRandomValues(new Uint8Array(n));
}

async function aesKeyFromPrf(prf: BufferSource) {
  const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: HKDF_INFO },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function seal(secret: Uint8Array<ArrayBuffer>, prf: BufferSource, credentialId: string, userId?: string, aaguid?: string): Promise<Vault> {
  const key = await aesKeyFromPrf(prf);
  const iv = random(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret);
  return { v: 1, credentialId, iv: toB64u(iv), ciphertext: toB64u(ct), ...(userId ? { userId } : {}), ...(aaguid ? { aaguid } : {}) };
}

export async function open(vault: Vault, prf: BufferSource): Promise<Uint8Array> {
  const key = await aesKeyFromPrf(prf);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(vault.iv) }, key, fromB64u(vault.ciphertext));
  return new Uint8Array(pt);
}

type PrfResults = { enabled?: boolean; results?: { first?: ArrayBuffer; second?: ArrayBuffer } };

function prfOf(cred: PublicKeyCredential): PrfResults | undefined {
  return (cred.getClientExtensionResults() as { prf?: PrfResults }).prf;
}

// A second salt, asked in the same ceremony as the first: it makes the key that wraps the recovery
// code (passkey-login.ts). The vault key and the wrap key never come from the same output.
const WRAP_SALT = new TextEncoder().encode('tegami/recovery-wrap/v1');
const PRF_BOTH = { eval: { first: PRF_SALT, second: WRAP_SALT } };

/** What one passkey ceremony gives: which passkey, and its two PRF outputs (the second is missing on some stores). */
export type Ceremony = { credentialId: string; prf1: ArrayBuffer; prf2?: ArrayBuffer; userId?: string; aaguid?: string };

function userHandleOf(cred: PublicKeyCredential): string | undefined {
  const h = (cred.response as AuthenticatorAssertionResponse).userHandle;
  return h && h.byteLength ? toB64u(h) : undefined;
}

async function evaluate(credentialId: string): Promise<{ prf: ArrayBuffer; userId?: string; attachment?: Attachment }> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      allowCredentials: [{ type: 'public-key', id: fromB64u(credentialId) }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: PRF_SALT } } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  const out = cred && prfOf(cred)?.results?.first;
  if (!out) throw new PasskeyUnsupportedError('PRF result missing');
  const userId = userHandleOf(cred);
  const at = cred.authenticatorAttachment;
  return { prf: out, ...(userId ? { userId } : {}), ...(at === 'platform' || at === 'cross-platform' ? { attachment: at } : {}) };
}

export function passkeysAvailable() {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;
}

/**
 * Asks for a passkey and returns both PRF outputs. With a credential id only that passkey is offered
 * (logout); without one the person picks among their passkeys for Tegami (login).
 */
export async function evaluateBoth(credentialId?: string): Promise<Ceremony> {
  if (!passkeysAvailable()) throw new PasskeyUnsupportedError('WebAuthn unavailable');
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: random(32),
      ...(credentialId ? { allowCredentials: [{ type: 'public-key' as const, id: fromB64u(credentialId) }] } : {}),
      userVerification: 'required',
      extensions: { prf: PRF_BOTH } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('cancelled');
  const r = prfOf(cred)?.results;
  if (!r?.first) throw new PasskeyUnsupportedError('PRF result missing');
  const userId = userHandleOf(cred);
  return { credentialId: toB64u(cred.rawId), prf1: r.first, ...(r.second ? { prf2: r.second } : {}), ...(userId ? { userId } : {}) };
}

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

/** The name of a passkey made before the account has a name: the local date and time, so each one can be told apart. */
function stampName(d = new Date()) {
  return `Tegami ${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Creates a passkey (named after the account when known, else Tegami and the date and time) and returns its credential id and PRF outputs. */
export async function createPasskey(displayName = ''): Promise<Ceremony> {
  if (!passkeysAvailable()) throw new PasskeyUnsupportedError('WebAuthn unavailable');
  const name = displayName.trim() || stampName();
  const userHandle = random(16);
  const userId = toB64u(userHandle);
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Tegami' },
      user: { id: userHandle, name, displayName: name },
      challenge: random(32),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: PRF_BOTH } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('cancelled');
  const credentialId = toB64u(cred.rawId);
  // Where the passkey is kept: only a creation reports it (a later use does not carry it).
  let aaguid: string | undefined;
  try {
    aaguid = aaguidToKeep((cred.response as AuthenticatorAttestationResponse).getAuthenticatorData?.());
  } catch {
    // The browser cannot say: no store is shown.
  }
  const prf = prfOf(cred);
  if (prf?.enabled === false) throw new PasskeyUnsupportedError('PRF not supported by this passkey');
  // Some platforms return the PRF output at creation, others only on the next use.
  if (prf?.results?.first) return { credentialId, prf1: prf.results.first, ...(prf.results.second ? { prf2: prf.results.second } : {}), userId, ...(aaguid ? { aaguid } : {}) };
  try {
    return { ...(await evaluateBoth(credentialId)), userId, ...(aaguid ? { aaguid } : {}) };
  } catch (e) {
    // The passkey was created, but using it again failed. Some password manager
    // extensions save a passkey yet cannot offer it back with PRF. A cancel here
    // looks the same, so the start screen offers both a retry and a fallback.
    if (e instanceof PasskeyUnsupportedError) throw e;
    throw new PasskeyUnsupportedError(`PRF unavailable after create: ${(e as Error)?.name ?? e}`);
  }
}

/** Creates a passkey and returns a vault holding `secret`. */
export async function createVault(secret: Uint8Array<ArrayBuffer>, displayName = ''): Promise<Vault> {
  const c = await createPasskey(displayName);
  return seal(secret, c.prf1, c.credentialId, c.userId, c.aaguid);
}

/** Asks for the passkey and returns the Nostr secret key. */
export async function unlockVault(vault: Vault): Promise<Uint8Array> {
  return open(vault, (await evaluate(vault.credentialId)).prf);
}

/** Like unlockVault, and also returns the passkey's user handle (base64url) when the passkey gives it. */
export async function unlockVaultWithHandle(vault: Vault): Promise<{ secret: Uint8Array; userId?: string; attachment?: Attachment }> {
  const r = await evaluate(vault.credentialId);
  return { secret: await open(vault, r.prf), ...(r.userId ? { userId: r.userId } : {}), ...(r.attachment ? { attachment: r.attachment } : {}) };
}

/**
 * Renames this account's passkey in the password manager (WebAuthn Signal API), where the browser has it.
 * Does nothing without the function or the user handle; a failure is ignored.
 */
export async function renamePasskey(userId: string | undefined, name: string): Promise<void> {
  const n = name.trim();
  if (!userId || !n || typeof PublicKeyCredential === 'undefined') return;
  const signal = (PublicKeyCredential as unknown as { signalCurrentUserDetails?: (o: object) => Promise<void> }).signalCurrentUserDetails;
  if (typeof signal !== 'function') return;
  try {
    await signal.call(PublicKeyCredential, { rpId: location.hostname, userId, name: n, displayName: n });
  } catch {
    // The browser or the password manager did not take it: the passkey keeps the name it has.
  }
}

/**
 * Tells the password manager (WebAuthn Signal API) that this passkey no longer belongs to an account, so it stops
 * offering it. Does nothing without the function or the credential id; a failure is ignored.
 */
export async function forgetPasskey(credentialId: string | undefined): Promise<void> {
  if (!credentialId || typeof PublicKeyCredential === 'undefined') return;
  const signal = (PublicKeyCredential as unknown as { signalUnknownCredential?: (o: object) => Promise<void> }).signalUnknownCredential;
  if (typeof signal !== 'function') return;
  try {
    // The same rp id as when the passkey was made (no rp.id was given, so the page's host name).
    await signal.call(PublicKeyCredential, { rpId: location.hostname, credentialId });
  } catch {
    // The browser or the password manager did not take it: the passkey stays in the list.
  }
}
