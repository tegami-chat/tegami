// The desktop app's "bundle": one passkey prompt at launch opens every account.
//
// The desktop app shows one view per account, all at once (desktop/main.js). Each account's secret key is
// kept by its own passkey (vault.ts); asking for every passkey at each launch would be a prompt per account.
// So the keys of all the accounts are also sealed together under one passkey, and the shell keeps the
// open keys in memory only (never on disk) so the views can hand them to each other.
//
// Sealed: localStorage "tegami.desktopBundle" = { v, credentialId, iv, ciphertext } (base64url). The plaintext
// is JSON { [accountId]: { pubkey, sk (hex) } }, encrypted with AES-GCM under a key from HKDF of the passkey's
// PRF output for BUNDLE_SALT (a salt of its own, never the one vault.ts uses).
// Nothing here runs in a browser: without window.tegamiDesktop every function falls back or does nothing.

import { getPublicKey } from 'nostr-tools/pure';
import { bytesToHex, hexToBytes } from 'nostr-tools/utils';

import { fromB64u, toB64u, unlockVaultWithHandle, open as openVault, type Vault } from './vault';

export type BundleEntry = { pubkey: string; sk: string };
export type BundleMap = Record<string, BundleEntry>;
export type BundleRecord = { v: 1; credentialId: string; iv: string; ciphertext: string };

export const BUNDLE_STORAGE = 'tegami.desktopBundle';
export const BUNDLE_SALT = new TextEncoder().encode('tegami/desktop-bundle/v1');
const BUNDLE_INFO = new TextEncoder().encode('tegami desktop bundle aes-gcm');
// The same salt vault.ts uses for the account's own key (not exported there).
const VAULT_SALT = new TextEncoder().encode('tegami/nostr-key/v1');

/** The AES-GCM key of the bundle from a passkey's PRF output (not extractable). */
export async function bundleKeyFromPrf(prf: BufferSource): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: BUNDLE_INFO }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function sealBundle(map: BundleMap, key: CryptoKey, credentialId: string): Promise<BundleRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(map)));
  return { v: 1, credentialId, iv: toB64u(iv), ciphertext: toB64u(ct) };
}

/** Decrypts a bundle (throws when the key is wrong or the data was changed). Entries are not checked yet: see verifyEntries. */
export async function openBundle(rec: BundleRecord, key: CryptoKey): Promise<BundleMap> {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(rec.iv) }, key, fromB64u(rec.ciphertext));
  const raw = JSON.parse(new TextDecoder().decode(pt)) as unknown;
  const out: BundleMap = {};
  if (raw && typeof raw === 'object') {
    for (const [id, e] of Object.entries(raw as Record<string, unknown>)) {
      const x = e as Partial<BundleEntry> | null;
      if (x && typeof x.pubkey === 'string' && typeof x.sk === 'string') out[id] = { pubkey: x.pubkey, sk: x.sk };
    }
  }
  return out;
}

/** True when this secret key (hex) is the one of this public key. */
export function keyMatches(skHex: string, pubkey: string): boolean {
  try {
    return /^[0-9a-f]{64}$/.test(skHex) && getPublicKey(hexToBytes(skHex)) === pubkey;
  } catch {
    return false;
  }
}

/**
 * Keeps only the entries whose secret key derives the stored public key and whose public key is the one the
 * accounts list has for that id (an account the list does not know, or knows by another key, is dropped).
 */
export function verifyEntries(map: BundleMap, pubkeyOf: (id: string) => string | undefined): BundleMap {
  const out: BundleMap = {};
  for (const [id, e] of Object.entries(map)) {
    if (keyMatches(e.sk, e.pubkey) && pubkeyOf(id) === e.pubkey) out[id] = e;
  }
  return out;
}

// ---------- the app's side (desktop only) ----------

type ShellSecret = { pubkey: string; skHex: string };
type Shell = {
  desktop?: boolean;
  secretReady?: (e: { accountId: string; pubkey: string; skHex: string }) => Promise<void>;
  secrets?: (m: Record<string, ShellSecret>) => Promise<void>;
  takeSecret?: (id: string) => Promise<ShellSecret | null>;
  onSecret?: (cb: (s: ShellSecret) => void) => () => void;
  holdBundle?: (cb: (m: Record<string, ShellSecret>) => void) => Promise<{ unsubscribe: () => void; initial: Record<string, ShellSecret> }>;
};

function shell(): Shell | null {
  const d = (globalThis as { tegamiDesktop?: Shell }).tegamiDesktop;
  return d?.desktop ? d : null;
}

export function isDesktopApp() {
  return shell() !== null;
}

function loadRecord(): BundleRecord | null {
  try {
    const r = JSON.parse(globalThis.localStorage?.getItem(BUNDLE_STORAGE) ?? 'null') as Partial<BundleRecord> | null;
    return r && r.v === 1 && typeof r.credentialId === 'string' && typeof r.iv === 'string' && typeof r.ciphertext === 'string' ? (r as BundleRecord) : null;
  } catch {
    return null;
  }
}

type PrfOut = { results?: { first?: ArrayBuffer; second?: ArrayBuffer } };

async function ceremony(credentialId: string, eval_: { first: Uint8Array; second?: Uint8Array }) {
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: fromB64u(credentialId) }],
      userVerification: 'required',
      extensions: { prf: { eval: eval_ } } as AuthenticationExtensionsClientInputs,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error('cancelled');
  const prf = (cred.getClientExtensionResults() as { prf?: PrfOut }).prf?.results;
  if (!prf?.first) throw new Error('PRF result missing');
  const h = (cred.response as AuthenticatorAssertionResponse).userHandle;
  return { prf1: prf.first, prf2: prf.second, userId: h && h.byteLength ? toB64u(h) : undefined };
}

// The key of the bundle, kept in this view's memory only, while this view is the one that holds it.
let holding: { key: CryptoKey; credentialId: string; stop: () => void } | null = null;
let saving: Promise<void> = Promise.resolve();

async function startHolding(key: CryptoKey, credentialId: string, pubkeyOf: (id: string) => string | undefined) {
  const d = shell();
  if (!d?.holdBundle) return;
  holding?.stop();
  const save = (m: Record<string, ShellSecret>) => {
    const map: BundleMap = {};
    for (const [id, s] of Object.entries(m)) map[id] = { pubkey: s.pubkey, sk: s.skHex };
    const checked = verifyEntries(map, pubkeyOf);
    if (!Object.keys(checked).length) return;
    // One write at a time, in order: the last map wins.
    saving = saving.then(async () => {
      try {
        globalThis.localStorage?.setItem(BUNDLE_STORAGE, JSON.stringify(await sealBundle(checked, key, credentialId)));
      } catch {
        // Storage is full or gone: the bundle stays as it was; per-account passkeys still work.
      }
    });
  };
  const { unsubscribe, initial } = await d.holdBundle(save);
  holding = { key, credentialId, stop: unsubscribe };
  save(initial);
}

/**
 * Unlocks an account's passkey vault in the desktop app. With a bundle: one prompt of the bundle's passkey opens
 * this account and hands every other account's key to the shell, which gives each to its own view.
 * Without one, or when it cannot be opened (cancelled, other passkey, changed data): this account's own passkey,
 * asked for the bundle's key too, so the bundle is made or renewed. In a browser: the plain unlock.
 */
export async function unlockOnDesktop(vault: Vault, accountId: string, pubkeyOf: (id: string) => string | undefined): Promise<{ secret: Uint8Array; userId?: string }> {
  const d = shell();
  if (!d || !globalThis.navigator?.credentials) return unlockVaultWithHandle(vault);
  const rec = loadRecord();
  if (rec) {
    try {
      const key = await bundleKeyFromPrf((await ceremony(rec.credentialId, { first: BUNDLE_SALT })).prf1);
      const map = verifyEntries(await openBundle(rec, key), pubkeyOf);
      const own = map[accountId];
      if (own) {
        const toShell: Record<string, ShellSecret> = {};
        for (const [id, e] of Object.entries(map)) toShell[id] = { pubkey: e.pubkey, skHex: e.sk };
        await d.secrets?.(toShell);
        await startHolding(key, rec.credentialId, pubkeyOf);
        return { secret: hexToBytes(own.sk) };
      }
    } catch {
      // Fall back to this account's own passkey.
    }
  }
  const c = await ceremony(vault.credentialId, { first: VAULT_SALT, second: BUNDLE_SALT });
  const secret = await openVault(vault, c.prf1);
  if (c.prf2) {
    try {
      await startHolding(await bundleKeyFromPrf(c.prf2), vault.credentialId, pubkeyOf);
    } catch {
      // No bundle this time.
    }
  }
  return { secret, ...(c.userId ? { userId: c.userId } : {}) };
}

function checked(s: ShellSecret | null, pubkey: string | undefined): Uint8Array | null {
  if (!s || !pubkey || s.pubkey !== pubkey || !keyMatches(s.skHex, s.pubkey)) return null;
  return hexToBytes(s.skHex);
}

/** The key the shell holds for this view's account (opened by another view's bundle prompt), checked against the accounts list. */
export async function takeShellSecret(accountId: string, pubkey: string | undefined): Promise<Uint8Array | null> {
  const d = shell();
  if (!d?.takeSecret) return null;
  return checked(await d.takeSecret(accountId), pubkey);
}

/** Calls cb with this account's key when the shell hands it over later. Returns the unsubscribe function. */
export function watchShellSecret(pubkeyNow: () => string | undefined, cb: (sk: Uint8Array) => void): () => void {
  const d = shell();
  if (!d?.onSecret) return () => {};
  return d.onSecret((s) => {
    const sk = checked(s, pubkeyNow());
    if (sk) cb(sk);
  });
}

/** This account is open here: the shell keeps its key in memory so the bundle can be renewed. */
export function announceUnlocked(accountId: string, sk: Uint8Array) {
  const d = shell();
  if (!d?.secretReady) return;
  void d.secretReady({ accountId, pubkey: getPublicKey(sk), skHex: bytesToHex(sk) });
}
