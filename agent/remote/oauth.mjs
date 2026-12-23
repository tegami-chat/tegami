// The connection's rules without HTTP: the window the owner opens, the numbers, the codes, the one
// grant and its tokens. Every step that spends something (a code, a refresh secret) does it before
// it returns, so two requests arriving together cannot both use it.

import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { CLIENT_ID, COMPANY, REDIRECT_URI, SCOPE, expired, fromFuture, isHex } from './config.mjs';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// How long a spent code is remembered, so that a second use takes its grant away.
const SPENT_MS = 10 * 60_000;

export class OAuth {
  /**
   * grant: the one kept by the gateway, already shape-checked. onDrop(grant, event) is told
   * whenever a grant ends; event is what the record says.
   */
  constructor({ config, now = Date.now, grant = null, onDrop = () => {} }) {
    this.config = config;
    this.now = now;
    this.onDrop = onDrop;
    this.resource = `${config.publicUrl}/mcp`;
    this.windowUntil = 0;
    this.wrong = 0;
    this.pending = new Map(); // hash of the wait secret -> { number, params, group, until, approved }
    this.codes = new Map(); // hash of the code -> { params, until }
    this.spent = new Map(); // hash of the code -> { grantId, until }
    this.access = new Map(); // hash of the access token -> { grantId, resource, until }
    this.grant = null;
    // A grant made for another address, past its life or dated ahead does not come back.
    if (grant && grant.resource === this.resource && !expired(grant, config, now()) && !fromFuture(grant, now())) this.grant = { ...grant };
  }

  #prune() {
    const t = this.now();
    if (this.windowUntil && t >= this.windowUntil) this.windowUntil = 0;
    for (const map of [this.pending, this.codes, this.spent, this.access]) for (const [key, v] of map) if (t >= v.until) map.delete(key);
    if (this.grant && expired(this.grant, this.config, t)) this.drop('disconnected');
  }

  // ---------- connecting ----------

  openWindow() {
    this.closeWindow();
    this.windowUntil = this.now() + this.config.connectMs;
    this.wrong = 0;
  }

  /** The owner stopped, or everything is being cut: nothing half-made survives. */
  closeWindow() {
    this.windowUntil = 0;
    this.pending.clear();
    this.codes.clear();
  }

  /**
   * { number, wait } for the page, or { refused: 'closed' | 'full' }. group: who is asking, by
   * address. A group over its share loses its own oldest page. When a net (the first 48 bits
   * of IPv6) or the whole is full, whoever in it holds the most gives one up; if nobody holds
   * clearly more than the newcomer, the newcomer is refused.
   */
  startConnect(params, group = 'unknown') {
    this.#prune();
    if (!this.windowUntil) return { refused: 'closed' };
    const net = (g) => g.split(':').slice(0, 3).join(':');
    const nets = Map.groupBy(this.pending, ([, p]) => net(p.group));
    const near = nets.get(net(group)) ?? [];
    const own = near.filter(([, p]) => p.group === group);
    // On a tie the one that came last, so that who was there first keeps its page.
    const most = (lists) => [...lists.values()].reduce((a, b) => (b.length >= a.length ? b : a));
    const greediest = (list) => most(Map.groupBy(list, ([, p]) => p.group));
    let from = null;
    if (own.length >= this.config.maxPendingPerIp) from = own;
    else if (near.length >= this.config.maxPendingPerNet) {
      from = greediest(near);
      if (from.length <= own.length + 1) return { refused: 'full' };
    } else if (this.pending.size >= this.config.maxPending) {
      from = most(nets);
      if (from.length <= near.length + 1) return { refused: 'full' };
      from = greediest(from);
    }
    const oldest = from?.find(([, p]) => !p.approved);
    if (oldest) this.pending.delete(oldest[0]);
    const taken = new Set([...this.pending.values()].map((p) => p.number));
    let number;
    do number = String(randomInt(0, 100_000_000)).padStart(8, '0');
    while (taken.has(number));
    const wait = randomBytes(32).toString('base64url');
    this.pending.set(sha256(wait), { number, params, group, until: this.windowUntil, approved: false });
    return { number, wait };
  }

  /** The number the owner typed. The right one approves that page alone and shuts the window. */
  enterNumber(number) {
    this.#prune();
    if (!this.windowUntil) return { ok: false, reason: 'closed' };
    const hit = [...this.pending].find(([, p]) => p.number === number);
    if (hit) {
      this.pending = new Map([[hit[0], { ...hit[1], approved: true }]]);
      this.windowUntil = 0;
      return { ok: true, reason: 'ok' };
    }
    this.wrong++;
    if (this.wrong >= this.config.maxWrong) {
      this.closeWindow();
      return { ok: false, reason: 'locked' };
    }
    return { ok: false, reason: 'wrong' };
  }

  /** What the page's wait secret leads to. The code is made once; the pending page ends with it. */
  poll(wait) {
    this.#prune();
    const key = sha256(String(wait));
    const p = this.pending.get(key);
    if (!p) return { status: 'gone' };
    if (!p.approved) return { status: 'waiting' };
    this.pending.delete(key);
    const code = randomBytes(32).toString('base64url');
    this.codes.set(sha256(code), { params: p.params, until: this.now() + this.config.codeMs });
    return { status: 'approved', code, params: p.params };
  }

  // ---------- tokens ----------

  /**
   * codes: every `code` value the request carried. All are spent here, whatever else is wrong
   * (invalid: what the HTTP layer already found wrong with the request).
   */
  exchange({ codes, clientId, redirectUri, verifier, resource, invalid }) {
    this.#prune();
    let found = null;
    let reused = false;
    for (const code of codes) {
      const key = sha256(code);
      const used = this.spent.get(key);
      if (used) {
        reused = true;
        if (this.grant && this.grant.id === used.grantId) this.drop('reuse');
        continue;
      }
      const entry = this.codes.get(key);
      if (!entry) continue;
      this.codes.delete(key);
      this.spent.set(key, { grantId: null, until: this.now() + SPENT_MS });
      found = { key, entry };
    }
    if (invalid) return { error: invalid, reused };
    if (!found || reused || codes.length !== 1) return { error: 'invalid_grant', reused };
    const { params } = found.entry;
    if (resource !== this.resource || resource !== params.resource) return { error: 'invalid_target' };
    if (clientId !== CLIENT_ID || redirectUri !== REDIRECT_URI) return { error: 'invalid_grant' };
    if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return { error: 'invalid_grant' };
    if (!same(createHash('sha256').update(verifier).digest('base64url'), params.challenge)) return { error: 'invalid_grant' };

    // One connection only.
    this.drop('disconnected');
    const t = this.now();
    this.grant = { id: randomBytes(16).toString('hex'), company: COMPANY, resource, refreshHash: '', createdAt: t, refreshedAt: t };
    this.spent.get(found.key).grantId = this.grant.id;
    return this.#issue();
  }

  refresh({ token, clientId, resource, invalid }) {
    this.#prune();
    const [prefix, id, secret, extra] = String(token ?? '').split('_');
    const g = this.grant;
    if (prefix !== 'tgr' || extra !== undefined || !isHex(id, 32) || !isHex(secret, 64) || !g || g.id !== id) return { error: invalid ?? 'invalid_grant' };
    // A secret that is not the current one was copied somewhere: end the connection.
    if (!same(sha256(secret), g.refreshHash)) {
      this.drop('reuse');
      return { error: invalid ?? 'invalid_grant', reused: true };
    }
    if (invalid) return { error: invalid };
    if (clientId !== CLIENT_ID) return { error: clientId === undefined ? 'invalid_request' : 'invalid_grant' };
    if (resource !== this.resource || resource !== g.resource) return { error: 'invalid_target' };
    g.refreshedAt = this.now();
    return this.#issue();
  }

  /** A new refresh secret and access token for the grant. Keeps one earlier access token, no more. */
  #issue() {
    const g = this.grant;
    const secret = randomBytes(32).toString('hex');
    g.refreshHash = sha256(secret);
    const access = `tga_${randomBytes(32).toString('hex')}`;
    const until = Math.min(this.now() + this.config.accessMs, g.createdAt + this.config.refreshMaxMs);
    while (this.access.size > 1) this.access.delete(this.access.keys().next().value);
    this.access.set(sha256(access), { grantId: g.id, resource: g.resource, until });
    return {
      grantId: g.id,
      tokens: { access_token: access, token_type: 'Bearer', expires_in: Math.max(1, Math.floor((until - this.now()) / 1000)), refresh_token: `tgr_${g.id}_${secret}`, scope: SCOPE },
    };
  }

  /** The grant id behind an access token that is good right now, else null. */
  checkAccess(token) {
    this.#prune();
    const a = this.access.get(sha256(String(token)));
    if (!a || a.resource !== this.resource || !this.grant || this.grant.id !== a.grantId) return null;
    return a.grantId;
  }

  /** Ends the grant, if there is one, with its access tokens. */
  drop(event) {
    const g = this.grant;
    if (!g) return false;
    this.grant = null;
    this.access.clear();
    this.onDrop(g, event);
    return true;
  }

  snapshot() {
    return this.grant ? { ...this.grant } : null;
  }
}
