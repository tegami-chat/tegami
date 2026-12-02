// Where a passkey is kept, as the person knows it, from the AAGUID the passkey reports when it is made
// (the 16 bytes in the attestation's authenticator data, written as a UUID).
//
// Source: the public list passkeydeveloper/passkey-authenticator-aaguids, aaguid.json
// (https://github.com/passkeydeveloper/passkey-authenticator-aaguids), opened and copied on 2026-12-02.
// The list had 67 entries then; the 17 below are the ones a person here is likely to meet. A passkey whose
// AAGUID is not here (or is all zeros, which iCloud Keychain and some password managers send) shows no store.

/** The value kept in the vault when the passkey reported all zeros: asked, and it did not say. */
export const AAGUID_UNKNOWN = 'unknown';

const STORES: Record<string, string> = {
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'iCloud キーチェーン',
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'Apple パスワード',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google パスワードマネージャー',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'MacのChrome',
  'b5397666-4885-aa6b-cebf-e52262a439a2': 'Chromium',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
  'd3452668-01fd-4c12-926c-83a4204853aa': 'Microsoft パスワードマネージャー',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass',
  'fdb141b2-5d84-443e-8a35-4698c205a502': 'KeePassXC',
  'eaecdef2-1c31-5634-8639-f1cbd9c00a08': 'KeePassDX',
  '9addb28c-b46f-4402-808f-019651441ff3': 'KeePassPasskey',
};

/** The store's name for a kept AAGUID, or undefined when it is not known. */
export function passkeyStoreName(aaguid: string | undefined): string | undefined {
  return aaguid ? STORES[aaguid.toLowerCase()] : undefined;
}

/** The AAGUID in an authenticator data (the 16 bytes after the 37-byte head), as a UUID; null when the data holds none. */
export function aaguidOf(authData: ArrayBuffer | undefined): string | null {
  if (!authData || authData.byteLength < 53) return null;
  const b = new Uint8Array(authData);
  // Flag bit 6: attested credential data follows the head.
  if (!(b[32] & 0x40)) return null;
  const hex = Array.from(b.slice(37, 53), (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** What the vault keeps for the AAGUID a passkey reported: the UUID, or AAGUID_UNKNOWN for all zeros; undefined when none was read. */
export function aaguidToKeep(authData: ArrayBuffer | undefined): string | undefined {
  const a = aaguidOf(authData);
  if (!a) return undefined;
  return /^[0-]+$/.test(a) ? AAGUID_UNKNOWN : a;
}
