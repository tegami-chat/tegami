// Who may write to this relay.
//
// Anyone can register a key, so modified apps work too. How a key registered decides how
// far its messages reach:
// - invite: registered with someone's invite code (the code sits in their invite link).
// - legacy: used Tegami before registration existed.
// - open:   registered without an invite (the web app proves a person with Cloudflare Turnstile).
// Envelopes written by an open key are marked, and a recipient's app shows them only from
// friends and known groups. So keys made in bulk cannot reach strangers, and they ring no
// notifications. An open key that later uses an invite code becomes an invite key.
//
// Invites: each invite or legacy key has one code. At most `per_day` keys (20 unless the
// operator changes it) can register with one code in 24 hours. Who invited whom is kept for
// 90 days, so the operator can stop a key and everyone below it in the invite tree (invitees,
// their invitees, and so on, MAX_INVITE_DEPTH levels); then it is forgotten.
//
// Deleted accounts (DELETE /account): the key's row and invite code go, and only the key and
// when it was deleted stay in deleted_keys, so the key cannot register again (a stopped key
// cannot come back by deleting itself) and envelopes for it are not kept.

export type Via = 'invite' | 'open' | 'legacy';
export type Member = { pubkey: string; via: Via; invited_by: string | null; created_at: number; banned: number; no_invites: number; child: number };

export const INVITES_PER_DAY = 20;
// A key that joined with an invite (not one the operator trusted, and not one that was here before registration)
// may invite only this many a day. Without it a tree grows 1, 20, 400, and one person's key count has no limit.
export const INVITED_KEYS_PER_DAY = 3;
export const INVITE_MEMORY_SECONDS = 90 * 24 * 60 * 60;
// How many levels down the invite tree an operator action follows (invitees, their invitees, ...). A chain
// of invited keys can be made by hand, so stopping only the first level lets a stopped key's helpers go on.
export const MAX_INVITE_DEPTH = 10;
// How far branch() follows a chain up before counting it with all other chains this long.
const MAX_BRANCH_STEPS = 1000;
// Most keys one action reaches through the tree: a bound on the work, and on a mistake.
const MAX_INVITE_TREE_KEYS = 5000;
const CODE_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

function now() {
  return Math.floor(Date.now() / 1000);
}

function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => CODE_ALPHABET[b % 32]).join('');
}

export class Members {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS members (
      pubkey TEXT PRIMARY KEY, via TEXT, invited_by TEXT, created_at INTEGER,
      banned INTEGER DEFAULT 0, no_invites INTEGER DEFAULT 0)`);
    sql.exec('CREATE INDEX IF NOT EXISTS members_invited_by ON members (invited_by, created_at)');
    sql.exec(`CREATE TABLE IF NOT EXISTS invites (
      code TEXT PRIMARY KEY, issuer TEXT UNIQUE, per_day INTEGER, created_at INTEGER)`);
    sql.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    // child: 1 for a key that joined with someone's invite. It stays after "who invited whom" is forgotten (90 days),
    // so the key keeps the smaller invite limit; it says nothing about who the inviter was.
    try {
      sql.exec('ALTER TABLE members ADD COLUMN child INTEGER DEFAULT 0');
    } catch {
      // Already there.
    }
    sql.exec('CREATE TABLE IF NOT EXISTS deleted_keys (pubkey TEXT PRIMARY KEY, deleted_at INTEGER)');
    // Registration started on 2026-11-13. Keys already in use then keep working: everyone
    // with an envelope waiting (senders keep a copy for their other devices, so senders too)
    // and everyone who turned on notifications.
    if (!sql.exec("SELECT v FROM meta WHERE k = 'children_marked'").toArray()[0]) {
      sql.exec("UPDATE members SET child = 1 WHERE via = 'invite' AND invited_by IS NOT NULL");
      sql.exec(
        'UPDATE invites SET per_day = ? WHERE per_day = ? AND issuer IN (SELECT pubkey FROM members WHERE child = 1)',
        INVITED_KEYS_PER_DAY,
        INVITES_PER_DAY,
      );
      sql.exec("INSERT INTO meta (k, v) VALUES ('children_marked', ?)", String(now()));
    }
    const seeded = sql.exec("SELECT v FROM meta WHERE k = 'members_seeded'").toArray()[0];
    if (!seeded) {
      const t = now();
      sql.exec("INSERT OR IGNORE INTO members (pubkey, via, created_at) SELECT DISTINCT p, 'legacy', ? FROM events", t);
      sql.exec("INSERT OR IGNORE INTO members (pubkey, via, created_at) SELECT DISTINCT pubkey, 'legacy', ? FROM push_devices", t);
      sql.exec("INSERT INTO meta (k, v) VALUES ('members_seeded', ?)", String(t));
    }
  }

  get(pubkey: string): Member | null {
    return (this.sql.exec('SELECT * FROM members WHERE pubkey = ?', pubkey).toArray()[0] as Member | undefined) ?? null;
  }

  /** Whether this key's account was deleted (it cannot register again). */
  deleted(pubkey: string): boolean {
    return this.sql.exec('SELECT 1 FROM deleted_keys WHERE pubkey = ?', pubkey).toArray().length > 0;
  }

  /**
   * Deletes a key's registration: its row and its invite code. Who it invited stays on their
   * rows until the 90 days are up (forgetOldInvites), like every invite record.
   */
  markDeleted(pubkey: string) {
    this.sql.exec('DELETE FROM members WHERE pubkey = ?', pubkey);
    this.sql.exec('DELETE FROM invites WHERE issuer = ?', pubkey);
    this.sql.exec('INSERT OR IGNORE INTO deleted_keys (pubkey, deleted_at) VALUES (?, ?)', pubkey, now());
  }

  /** Invite and legacy keys reach strangers and can invite others. */
  trusted(m: Member | null): boolean {
    return !!m && !m.banned && m.via !== 'open';
  }

  /** This key's invite code, made the first time it is asked for. Null if it may not invite. */
  code(m: Member | null): string | null {
    if (!this.trusted(m) || m!.no_invites) return null;
    const row = this.sql.exec('SELECT code FROM invites WHERE issuer = ?', m!.pubkey).toArray()[0];
    if (row) return row.code as string;
    const code = newCode();
    this.sql.exec('INSERT INTO invites (code, issuer, per_day, created_at) VALUES (?, ?, ?, ?)', code, m!.pubkey, m!.child ? INVITED_KEYS_PER_DAY : INVITES_PER_DAY, now());
    return code;
  }

  /**
   * The key that issued this code, if it may still invite today. 'used-up' when 20 keys
   * already registered with it in the last 24 hours.
   */
  inviter(code: string): string | 'used-up' | null {
    const row = this.sql.exec('SELECT issuer, per_day FROM invites WHERE code = ?', code).toArray()[0];
    if (!row) return null;
    const issuer = this.get(row.issuer as string);
    if (!this.trusted(issuer) || issuer!.no_invites) return null;
    const today = this.sql
      .exec('SELECT COUNT(*) AS n FROM members WHERE invited_by = ? AND created_at > ?', issuer!.pubkey, now() - 86400)
      .one().n as number;
    return today >= (row.per_day as number) ? 'used-up' : issuer!.pubkey;
  }

  /** Registers (or upgrades an open key) with an invite. */
  joinWithInvite(pubkey: string, inviter: string) {
    const m = this.get(pubkey);
    if (m && (m.via !== 'open' || m.banned)) return;
    this.sql.exec(
      "INSERT OR REPLACE INTO members (pubkey, via, invited_by, created_at, banned, no_invites, child) VALUES (?, 'invite', ?, ?, 0, 0, 1)",
      pubkey,
      inviter,
      now(),
    );
  }

  joinOpen(pubkey: string) {
    this.sql.exec("INSERT OR IGNORE INTO members (pubkey, via, created_at) VALUES (?, 'open', ?)", pubkey, now());
  }

  /** How many keys registered, by how, and how many are stopped. Numbers only. */
  counts() {
    const n = (where: string) => this.sql.exec(`SELECT COUNT(*) AS n FROM members ${where}`).one().n as number;
    return { total: n(''), invite: n("WHERE via = 'invite'"), open: n("WHERE via = 'open'"), legacy: n("WHERE via = 'legacy'"), banned: n('WHERE banned = 1'), deleted: this.sql.exec('SELECT COUNT(*) AS n FROM deleted_keys').one().n as number };
  }

  /** Forgets who invited whom after 90 days. */
  forgetOldInvites() {
    this.sql.exec('UPDATE members SET invited_by = NULL WHERE invited_by IS NOT NULL AND created_at < ?', now() - INVITE_MEMORY_SECONDS);
  }

  /**
   * The top of this key's invite tree: follow "invited by" up (at most MAX_INVITE_DEPTH + 1 steps). A key nobody
   * invited, or whose inviter is forgotten (after 90 days), is its own top. Used to count what a whole tree
   * does in a day; nothing is stored.
   */
  root(pubkey: string): string {
    let k = pubkey;
    for (let i = 0; i <= MAX_INVITE_DEPTH; i++) {
      const up = this.sql.exec('SELECT invited_by FROM members WHERE pubkey = ?', k).toArray()[0]?.invited_by as string | null | undefined;
      if (!up || up === k) return k;
      k = up;
    }
    return k;
  }

  /**
   * Which branch of the invite tree `sender` belongs to, as `recipient` sees it: follow "invited by" up from the
   * sender; the last key before reaching the recipient or one of those who (directly or not) invited the
   * recipient, or else the top. So a top that many people share does not make all of them one group. A sender
   * who is one of those is their own branch. Unlike root(), not cut at MAX_INVITE_DEPTH: a long chain is still one
   * branch. A key is visited once (a loop in the rows ends), and past MAX_BRANCH_STEPS all chains are one branch.
   */
  branch(sender: string, recipient: string): string {
    const up = (k: string) => this.sql.exec('SELECT invited_by FROM members WHERE pubkey = ?', k).toArray()[0]?.invited_by as string | null | undefined;
    const above = new Set([recipient]);
    for (let k = up(recipient); k && !above.has(k) && above.size <= MAX_BRANCH_STEPS; k = up(k)) above.add(k);
    let k = sender;
    const seen = new Set([sender]);
    while (!above.has(k)) {
      const next = up(k);
      if (!next || seen.has(next) || above.has(next)) break;
      if (seen.size > MAX_BRANCH_STEPS) return 'deep';
      seen.add(next);
      k = next;
    }
    return k;
  }

  /**
   * Everyone below `pubkey` in the invite tree, down to MAX_INVITE_DEPTH levels (not `pubkey` itself).
   * A key is visited once, so a loop in the rows cannot run forever.
   */
  inviteTree(pubkey: string): string[] {
    const seen = new Set<string>([pubkey]);
    let level = [pubkey];
    for (let depth = 0; depth < MAX_INVITE_DEPTH && level.length; depth++) {
      const next: string[] = [];
      for (const parent of level) {
        for (const r of this.sql.exec('SELECT pubkey FROM members WHERE invited_by = ?', parent).toArray()) {
          const k = r.pubkey as string;
          if (seen.has(k)) continue;
          if (seen.size > MAX_INVITE_TREE_KEYS) return [...seen].slice(1);
          seen.add(k);
          next.push(k);
        }
      }
      level = next;
    }
    return [...seen].slice(1);
  }

  /** The operator's actions. Returns how many keys changed. */
  admin(action: string, pubkey: string, opts: { invitees?: boolean; per_day?: number }): number | null {
    const keys = [pubkey];
    if (opts.invitees) keys.push(...this.inviteTree(pubkey));
    let changed = 0;
    for (const k of keys) {
      switch (action) {
        case 'ban':
          // A key that never registered can be stopped too.
          this.sql.exec("INSERT OR IGNORE INTO members (pubkey, via, created_at) VALUES (?, 'open', ?)", k, now());
          changed += this.sql.exec('UPDATE members SET banned = 1 WHERE pubkey = ?', k).rowsWritten;
          break;
        case 'trust':
          // For keys the operator vouches for (the official account, tests): as if invited.
          this.sql.exec("INSERT OR IGNORE INTO members (pubkey, via, created_at) VALUES (?, 'invite', ?)", k, now());
          changed += this.sql.exec("UPDATE members SET via = 'invite' WHERE pubkey = ? AND via = 'open'", k).rowsWritten || 1;
          break;
        case 'unban':
          changed += this.sql.exec('UPDATE members SET banned = 0 WHERE pubkey = ?', k).rowsWritten;
          break;
        case 'stop-invites':
          changed += this.sql.exec('UPDATE members SET no_invites = 1 WHERE pubkey = ?', k).rowsWritten;
          break;
        case 'allow-invites':
          changed += this.sql.exec('UPDATE members SET no_invites = 0 WHERE pubkey = ?', k).rowsWritten;
          break;
        case 'set-limit': {
          const n = opts.per_day;
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100_000) return null;
          this.code(this.get(k));
          changed += this.sql.exec('UPDATE invites SET per_day = ? WHERE issuer = ?', n, k).rowsWritten;
          break;
        }
        default:
          return null;
      }
    }
    return changed;
  }
}

/** Cloudflare Turnstile: did a person (not a script) solve the check on the web page? */
export async function turnstileOk(token: string, secret: string | undefined, ip: string, devLocal: boolean): Promise<boolean> {
  if (!secret) return devLocal && token === 'dev-pass';
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip !== 'unknown') form.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    const out = (await res.json()) as { success?: boolean };
    return out.success === true;
  } catch {
    return false;
  }
}
