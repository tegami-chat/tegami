// The limits the relay keeps in memory: token buckets and counts per day, per key and per network address.
// sweep() drops what no longer limits anything, so who did what is not kept longer than it is needed.

/** How many records one table holds before the least useful are dropped. */
const LIMITER_MAX_KEYS = 50_000;
let limiterMax = LIMITER_MAX_KEYS;
/** Tests use a small table; anything that is not a positive number puts the normal size back. */
export function setLimiterMax(n?: number) {
  limiterMax = n || LIMITER_MAX_KEYS;
}

/**
 * Makes room once a Map holds more than limiterMax entries (down to 90%). Entries that limit nothing right now
 * (`idle`: a bucket that is full again, a count from an earlier day) go first; only when there are not enough of
 * them, the oldest records that are not refusing anything (`limiting`: a used-up bucket) go next, and the records that
 * are refusing something right now go last. Someone who makes a record for every address they can reach cannot
 * push out the records of addresses that are used up.
 */
export function trimOldest<V>(m: Map<string, V>, idle?: (v: V) => boolean, limiting?: (v: V) => boolean) {
  if (m.size <= limiterMax) return;
  let drop = m.size - (limiterMax - Math.ceil(limiterMax / 10));
  const pass = (pick: (v: V) => boolean) => {
    for (const [k, v] of m) {
      if (drop <= 0) return;
      if (pick(v)) {
        m.delete(k);
        drop--;
      }
    }
  };
  if (idle) pass(idle);
  if (limiting) pass((v) => !limiting(v));
  pass(() => true);
}

export type Rate = { burst: number; perSecond: number };

/** Token bucket: `burst` sends at once, refilling at `perSecond`. `over` replaces both (tests, per-call limits). */
export class Buckets {
  // Each record remembers the rate it was last used with, so sweep() can tell when it is full again.
  private b = new Map<string, { tokens: number; at: number; burst?: number; per?: number }>();
  constructor(private burst: number, private perSecond: number) {}
  private level(key: string, over?: Rate) {
    const burst = over?.burst ?? this.burst;
    const per = over?.perSecond ?? this.perSecond;
    const t = Date.now() / 1000;
    const cur = this.b.get(key) ?? { tokens: burst, at: t };
    cur.tokens = Math.min(burst, cur.tokens + (t - cur.at) * per);
    cur.at = t;
    return { cur, burst, per };
  }
  private store(key: string, cur: { tokens: number; at: number; burst?: number; per?: number }, burst: number, per: number) {
    cur.burst = burst;
    cur.per = per;
    this.b.delete(key); // re-insert so the least recently used keys are the ones dropped
    this.b.set(key, cur);
    // A full bucket limits nothing, so it is the first to go when the table is full.
    const now = () => Date.now() / 1000;
    trimOldest(
      this.b,
      (v) => v.tokens + (now() - v.at) * per >= burst,
      (v) => v.tokens + (now() - v.at) * per < 1,
    );
  }
  get size() {
    return this.b.size;
  }
  /** Forgets every bucket that is full again: it limits nothing, and its key says who did something. */
  sweep() {
    const t = Date.now() / 1000;
    for (const [k, v] of this.b) {
      const burst = v.burst ?? this.burst;
      if (v.tokens + (t - v.at) * (v.per ?? this.perSecond) >= burst) this.b.delete(k);
    }
  }
  /** Whether `cost` could be taken now. Takes nothing. */
  can(key: string, cost = 1, over?: Rate): boolean {
    const { cur, burst, per } = this.level(key, over);
    this.store(key, cur, burst, per);
    return cur.tokens >= cost;
  }
  take(key: string, cost = 1, over?: Rate): boolean {
    const { cur, burst, per } = this.level(key, over);
    this.store(key, cur, burst, per); // memory guard; a dropped bucket only errs towards allowing, and only for idle keys
    if (cur.tokens < cost) return false;
    cur.tokens -= cost;
    return true;
  }
  /** For a budget that may run into debt: takes `n` even if that leaves less than nothing (down to -burst). */
  charge(key: string, n: number, over?: Rate) {
    const { cur, burst, per } = this.level(key, over);
    cur.tokens = Math.max(-burst, cur.tokens - n);
    this.store(key, cur, burst, per);
  }
  /** Whether anything is left (above zero). Takes nothing. */
  hasSome(key: string, over?: Rate): boolean {
    const { cur, burst, per } = this.level(key, over);
    this.store(key, cur, burst, per);
    return cur.tokens > 0;
  }
}

/** The address blocks a limit counts: the address (its /64 for IPv6), and for IPv6 also its /48 and /32. */
function ipLevels(ip: string): string[] {
  if (!ip.includes(':')) return [ip];
  const g = ip.split(':');
  return [ip, g.slice(0, 3).join(':'), g.slice(0, 2).join(':')];
}
/** How much looser each level is than the /64 (or the IPv4 address). */
const IP_LEVEL_SCALE = [1, 4, 16];
const scaled = (r: Rate, i: number): Rate => ({ burst: r.burst * IP_LEVEL_SCALE[i], perSecond: r.perSecond * IP_LEVEL_SCALE[i] });

/** A limit per network address: the /64 level plus, for IPv6, a 4 times looser /48 and 16 times looser /32. Any one used up refuses. */
export class IpBuckets {
  private b: Buckets[];
  constructor(burst: number, perSecond: number) {
    this.b = IP_LEVEL_SCALE.map((k) => new Buckets(burst * k, perSecond * k));
  }
  get size() {
    return this.b.reduce((n, b) => n + b.size, 0);
  }
  sweep() {
    for (const b of this.b) b.sweep();
  }
  /** Whether `cost` could be taken now. Takes nothing. */
  can(ip: string, cost = 1): boolean {
    return ipLevels(ip).every((k, i) => this.b[i].can(k, cost));
  }
  take(ip: string, cost = 1): boolean {
    const keys = ipLevels(ip);
    if (!keys.every((k, i) => this.b[i].can(k, cost))) return false;
    keys.forEach((k, i) => this.b[i].take(k, cost));
    return true;
  }
  /** A budget run into debt (see Buckets.charge): is anything left, and take `n`. `over` is the /64 level's limit. */
  hasSome(ip: string, over: Rate): boolean {
    return ipLevels(ip).every((k, i) => this.b[i].hasSome(k, scaled(over, i)));
  }
  charge(ip: string, n: number, over: Rate) {
    ipLevels(ip).forEach((k, i) => this.b[i].charge(k, n, scaled(over, i)));
  }
}

/** Counts per key for the current UTC day, in memory only. `take` adds `n` unless that would pass `limit`. */
export class DayCounter {
  private m = new Map<string, { day: number; n: number }>();
  get size() {
    return this.m.size;
  }
  /** Forgets every count from another day: nothing is kept about who did what after the day is over. */
  sweep() {
    const today = Math.floor(Date.now() / 86_400_000);
    for (const [k, v] of this.m) if (v.day !== today) this.m.delete(k);
  }
  take(key: string, limit: number, n = 1): boolean {
    const day = Math.floor(Date.now() / 86_400_000);
    let cur = this.m.get(key);
    if (!cur || cur.day !== day) cur = { day, n: 0 };
    this.m.delete(key);
    this.m.set(key, cur);
    // A count from an earlier day limits nothing: it goes first when the table is full.
    trimOldest(this.m, (v) => v.day !== Math.floor(Date.now() / 86_400_000));
    if (cur.n + n > limit) return false;
    cur.n += n;
    return true;
  }
  /** The count for this key today, without adding anything. */
  peek(key: string): number {
    const cur = this.m.get(key);
    return cur && cur.day === Math.floor(Date.now() / 86_400_000) ? cur.n : 0;
  }
}

/** A daily count per network address, with the same looser /48 and /32 levels as IpBuckets. */
export class IpDayCounter {
  private d = IP_LEVEL_SCALE.map(() => new DayCounter());
  get size() {
    return this.d.reduce((n, d) => n + d.size, 0);
  }
  sweep() {
    for (const d of this.d) d.sweep();
  }
  take(ip: string, limit: number): boolean {
    const keys = ipLevels(ip);
    if (!keys.every((k, i) => this.d[i].peek(k) + 1 <= limit * IP_LEVEL_SCALE[i])) return false;
    keys.forEach((k, i) => this.d[i].take(k, limit * IP_LEVEL_SCALE[i]));
    return true;
  }
}
