// Direct delivery to iPhones through Apple's push service (APNs), with a token-based
// connection (an ES256 JWT signed with the .p8 key). The relay sends a fixed sentence and
// an opaque tag the device chose; never the sender, a count or the account's public key.

const PRODUCTION_HOST = 'https://api.push.apple.com';
// Apple refuses a new JWT less than 20 minutes after the last one (429 TooManyProviderTokenUpdates)
// and one older than 60 minutes (403 ExpiredProviderToken), so a token is reused for 50.
const JWT_REUSE_SECONDS = 50 * 60;
const JWT_MIN_AGE_SECONDS = 20 * 60;

export type ApnsEnv = {
  APNS_KEY?: string; // the .p8 file's text (PEM), a Worker secret
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string; // the app's bundle id
  APNS_HOST?: string; // tests only: honored only when devPush is on
};

// fp: which key material signed it, in case the key is replaced under the same id. A JWT stored before has none.
type StoredJwt = { jwt: string; iat: number; kid: string; team: string; fp?: string };

const b64u = (bytes: ArrayBuffer | Uint8Array) => {
  let s = '';
  for (const b of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const enc = (o: object) => b64u(new TextEncoder().encode(JSON.stringify(o)));

// timestamp: with a 410, the time (ms) since which Apple holds the token invalid.
export type ApnsResult = { status: number; reason?: string; timestamp?: number };

export class Apns {
  private key: Promise<CryptoKey>;
  private fingerprint: Promise<string>;
  private host: string;
  private topic: string;
  // One JWT being made at a time, so concurrent sends do not each make (and store) their own.
  private making: Promise<StoredJwt> | null = null;
  private cached: StoredJwt | null = null;

  private constructor(
    private env: Required<Pick<ApnsEnv, 'APNS_KEY' | 'APNS_KEY_ID' | 'APNS_TEAM_ID'>> & ApnsEnv,
    private storage: DurableObjectStorage,
    devPush: boolean,
  ) {
    const der = Uint8Array.from(atob(env.APNS_KEY.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    this.key = crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    this.key.catch(() => {}); // a bad key shows when sending; not as an unhandled rejection here
    this.fingerprint = crypto.subtle.digest('SHA-256', der).then((h) => [...new Uint8Array(h).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join(''));
    this.topic = env.APNS_TOPIC || 'chat.tegami.app';
    this.host = devPush && env.APNS_HOST ? env.APNS_HOST : PRODUCTION_HOST;
  }

  /** Null unless the key, key id and team id are all set. */
  static from(env: ApnsEnv, storage: DurableObjectStorage, devPush: boolean): Apns | null {
    if (!env.APNS_KEY || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) return null;
    try {
      return new Apns(env as never, storage, devPush);
    } catch {
      return null;
    }
  }

  private async token(force: boolean): Promise<StoredJwt> {
    if (this.making) return this.making;
    const making = (async () => {
      const kid = this.env.APNS_KEY_ID;
      const team = this.env.APNS_TEAM_ID;
      const now = Math.floor(Date.now() / 1000);
      // Durable Object memory is lost when it sleeps, so the JWT is kept in storage too.
      const have = this.cached ?? (await this.storage.get<StoredJwt>('apns_jwt')) ?? null;
      const fp = await this.fingerprint;
      const usable = have && have.kid === kid && have.team === team && (have.fp === undefined || have.fp === fp) && now - have.iat < JWT_REUSE_SECONDS;
      // A forced renewal still waits out Apple's 20 minute minimum.
      if (usable && !(force && now - have.iat > JWT_MIN_AGE_SECONDS)) return (this.cached = have);
      const unsigned = `${enc({ alg: 'ES256', kid })}.${enc({ iss: team, iat: now })}`;
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await this.key, new TextEncoder().encode(unsigned));
      const made: StoredJwt = { jwt: `${unsigned}.${b64u(sig)}`, iat: now, kid, team, fp };
      await this.storage.put('apns_jwt', made);
      return (this.cached = made);
    })();
    this.making = making;
    try {
      return await making;
    } finally {
      // Cleared here, not inside: with a cached JWT the function above ends before `making` is assigned.
      if (this.making === making) this.making = null;
    }
  }

  /** Sends one notification to one device. Status 410 means the device token is gone. */
  async send(deviceToken: string, tag: string, kind: 'message' | 'call'): Promise<ApnsResult> {
    const now = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      aps: { alert: { body: kind === 'call' ? '着信があります' : '新しいメッセージがあります' }, sound: 'default' },
      a: tag, // the device finds the account from this; the relay's public key for it never goes to Apple
    });
    const once = async (t: StoredJwt) => {
      const res = await fetch(`${this.host}/3/device/${deviceToken}`, {
        method: 'POST',
        headers: {
          authorization: `bearer ${t.jwt}`,
          'apns-topic': this.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'apns-expiration': String(now + (kind === 'call' ? 60 : 86400)),
          'apns-collapse-id': `${kind === 'call' ? 'c' : 'm'}-${tag}`,
          'content-type': 'application/json',
        },
        body,
      });
      let reason: string | undefined;
      let timestamp: number | undefined;
      if (res.status !== 200) {
        try {
          const b = (await res.json()) as { reason?: unknown; timestamp?: unknown };
          const r = b?.reason;
          reason = typeof r === 'string' && /^[A-Za-z0-9]{1,40}$/.test(r) ? r : 'other';
          if (typeof b?.timestamp === 'number' && b.timestamp > 0) timestamp = b.timestamp;
        } catch {
          reason = undefined;
        }
      }
      return { status: res.status, reason, timestamp };
    };
    const t = await this.token(false);
    const first = await once(t);
    const staleJwt = first.reason === 'ExpiredProviderToken' || first.reason === 'InvalidProviderToken';
    if (first.status === 403 && staleJwt && now - t.iat > JWT_MIN_AGE_SECONDS) {
      return once(await this.token(true));
    }
    return first;
  }
}
