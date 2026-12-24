// What of the mailbox is still to be read, over all the connections of one open account.
//
// The relay answers one REQ with the newest envelopes, and older ones are asked for page by page
// (catch-up.ts). A page can be refused and a connection can drop before the last one. So the place
// reached is kept until the end was seen, and the next connection goes on from there. It is kept in
// memory only: a new start reads the whole mailbox again.

import type { SimplePool } from 'nostr-tools/pool';
import { catchUp, type Page } from './catch-up';

/** A later connection asks for this much: the time on an envelope is up to 2 days back. */
const WINDOW_SECONDS = 3 * 86400;
/** An answer is given up when the relay says nothing for this long, counted from the last envelope. */
export const ANSWER_MS = 30_000;
/** The pool's own time limit for the stored events of a subscription: long, so that ours comes first. */
export const POOL_ANSWER_MS = 10 * 60_000;

/**
 * Callbacks for one subscription of the pool. The pool reports the end of the stored events also when the
 * relay refused or could not be reached (before it calls `onclose`), and after its own time limit. `answered`
 * is called for the relay's own end only, `failed` otherwise. `late`: nothing came for too long, so the
 * subscription is still open and nothing else will tell. Call `beat` for every envelope.
 */
export function hearAnswer(h: { answered: () => void; failed: (why: string, late?: boolean) => void; ms?: number; poolMs?: number }) {
  const asked = Date.now();
  let done = false;
  let closed = false;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const end = (then: () => void) => {
    if (done) return;
    done = true;
    clearTimeout(quiet);
    then();
  };
  const beat = () => {
    if (done) return;
    clearTimeout(quiet);
    quiet = setTimeout(() => end(() => h.failed('no answer', true)), h.ms ?? ANSWER_MS);
  };
  beat();
  return {
    beat,
    oneose: () =>
      queueMicrotask(() => {
        if (closed) return;
        // 100ms: a timer may fire a little early by the clock.
        if (Date.now() - asked >= (h.poolMs ?? POOL_ANSWER_MS) - 100) return end(() => h.failed('no answer', true));
        end(h.answered);
      }),
    onclose: (reasons: { reason: string }[]) => {
      closed = true;
      end(() => h.failed(reasons.map((r) => r.reason).join(' ') || 'closed'));
    },
  };
}

/**
 * The callbacks of the app's own subscription: the envelopes of the first answer, then what to do. An answer
 * that goes quiet is, as far as it came, the newest part of the whole one, so reading goes on from what
 * arrived. `silent`: nothing came at all while the connection stays open, so nothing else would ask again.
 * When the subscription is closed, the caller asks again by itself.
 */
export function hearFirst(h: { answered: (head: Page['events']) => void; silent: () => void; ms?: number }) {
  const head: Page['events'] = [];
  let answered = false;
  const heard = hearAnswer({
    ms: h.ms,
    answered: () => {
      answered = true;
      h.answered(head.slice());
    },
    failed: (_why, late) => {
      if (!late) return;
      if (!head.length) return h.silent();
      answered = true;
      h.answered(head.slice());
    },
  });
  return {
    onevent: (ev: Page['events'][number]) => {
      if (!answered) head.push({ id: ev.id, created_at: ev.created_at });
      heard.beat();
    },
    oneose: heard.oneose,
    onclose: heard.onclose,
  };
}

/**
 * One timer for asking again. Of two times asked for, the earlier one stands. Measured on a clock that does
 * not move when the device's clock is set.
 */
export function earliestTimer(run: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  const clear = () => {
    clearTimeout(timer);
    due = Infinity;
  };
  return {
    clear,
    after(ms: number) {
      if (performance.now() + ms >= due) return;
      clear();
      due = performance.now() + ms;
      timer = setTimeout(() => {
        due = Infinity;
        run();
      }, ms);
    },
  };
}

/**
 * `work`, given up when nothing has moved for `ms` (`movedAt` says when something last did), and after
 * `most` in all even while things move.
 */
export function whileMoving<T>(work: Promise<T>, movedAt: () => number, ms: number, most = Infinity): Promise<T> {
  const began = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<never>((_, fail) => {
    const look = () => {
      const left = Math.min(Math.max(began, movedAt()) + ms, began + most) - Date.now();
      if (left <= 0) return fail(new Error('inbox not read'));
      timer = setTimeout(look, left);
    };
    look();
  });
  return Promise.race([work, stuck]).finally(() => clearTimeout(timer));
}

/** `until_id`, with `until`: go on after that envelope. A relay that does not know it sends the whole second. */
export type Range = { since?: number; until?: number; until_id?: string };

/** The last envelope of an answer as the relay orders it: newest first, then by id within a second. */
type Place = { at: number; id?: string };
const further = (place: Place, e: { id: string; created_at: number }): Place =>
  e.created_at < place.at || (e.created_at === place.at && e.id > (place.id ?? '')) ? { at: e.created_at, id: e.id } : place;

export type Ask = {
  /** `since` of the subscription to open; undefined: everything. */
  since?: number;
  /**
   * Call with the first answer of that subscription, once its envelopes are handled. Reads the pages that are
   * left. True when the end was reached; false when something is still to be read.
   */
  read: (
    head: Page['events'],
    page: (range: Range) => Promise<Page>,
    opts: { stopped: () => boolean; wait?: (ms: number) => Promise<void> },
  ) => Promise<boolean>;
};

export function inboxReading(clock: () => number = () => Math.floor(Date.now() / 1000)) {
  /**
   * The read that is not finished: its range starts at `since`, everything newer than `until` has been read
   * (undefined: not even the first answer) up to the envelope `id` of that second, and what arrived after
   * `from` may not have been.
   */
  let left: { since?: number; until?: number; id?: string; from: number } | null = { from: clock() };
  let waiting: (() => void)[] = [];

  return {
    /** Resolves when nothing is left to be read. */
    whenRead: () => (left ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve()),

    /** For each new subscription. */
    ask(): Ask {
      const from = clock();
      // Unfinished from now on, until the end is seen.
      left ??= { since: from - WINDOW_SECONDS, from };
      const reached = left.until;
      const reachedId = left.id;
      // Going on from a place further back: what came since that reading began is asked for first.
      const since = reached === undefined ? left.since : left.from - WINDOW_SECONDS;
      return {
        since,
        async read(head, page, opts) {
          /** Reads back from `until`. True at the end of the range. */
          const walk = async (from: number | undefined, seen: Iterable<string>, start: Place, keep: boolean) => {
            let end = false;
            let place = start;
            await catchUp({
              seen: new Set(seen),
              oldest: start.at,
              past: true,
              ...opts,
              onEnd: () => (end = true),
              page: async (before) => {
                const after = place.id !== undefined && place.at === before ? { until_id: place.id } : {};
                const res = await page({ ...(from === undefined ? {} : { since: from }), until: before, ...after });
                if (res.closed === null) {
                  for (const e of res.events) place = further(place, e);
                  if (keep && left && !opts.stopped()) {
                    left.until = place.at;
                    left.id = place.id;
                  }
                }
                return res;
              },
            });
            return end && !opts.stopped();
          };
          if (opts.stopped() || !left) return false;
          const last = head.reduce(further, { at: Infinity });
          const ids = head.map((e) => e.id);
          if (reached === undefined) {
            // The first answer is the start of the unfinished read itself.
            if (head.length) {
              left.until = last.at;
              left.id = last.id;
              if (!(await walk(left.since, ids, last, true))) return false;
            }
          } else {
            if (head.length && !(await walk(since, ids, last, false))) return false;
            left.from = from;
            if (!(await walk(left.since, [], { at: reached, id: reachedId }, true))) return false;
          }
          left = null;
          for (const resolve of waiting.splice(0)) resolve();
          return true;
        },
      };
    },
  };
}

type Params = Parameters<SimplePool['subscribe']>[2];
type Envelope = Parameters<NonNullable<Params['onevent']>>[0];

/**
 * The app's subscription to its mailbox, and the older pages behind it, on the pool given. `take` handles an
 * envelope and `afterThese` runs once what was taken before is handled. `hold` and `release`: what waits
 * until the mailbox is read.
 */
export function inboxWire(o: {
  pool: Pick<SimplePool, 'subscribe' | 'close'>;
  relays: string[];
  me: string;
  onauth?: Params['onauth'];
  reading: ReturnType<typeof inboxReading>;
  afterThese: (then: () => void) => void;
  take: (ev: Envelope) => void;
  retryMs: number;
  /** The silence an answer is given up after; shorter in tests. */
  ms?: number;
  connected: () => void;
  hold: () => void;
  synced: (at: number) => void;
  release: () => void;
}) {
  const { pool, relays, onauth, reading, afterThese, take } = o;
  // Keep receiving. When the connection drops (a phone puts the browser away), the
  // library reconnects and asks again before logging in, the relay refuses, and the
  // subscription ends for good. So whenever it ends, and whenever the app comes back
  // to the screen or the network returns, subscribe again (the pool logs in first).
  let sub: { close: () => void } | null = null;
  let disposed = false;
  // The silence an answer is given up after. On a slow line what the app is sending goes first, and an ask
  // waits behind it: each time the connection was closed for silence, the next one gets longer.
  const initial = o.ms ?? ANSWER_MS;
  let quiet = initial;
  const shut = () => {
    quiet = Math.min(quiet * 2, 4 * initial);
    pool.close(relays);
  };
  const retry = earliestTimer(() => open());
  const openAfter = retry.after;
  const open = () => {
    if (disposed) return;
    retry.clear();
    const old = sub;
    sub = null;
    old?.close();
    // The whole mailbox until it has been read to the end once, then only what is new.
    const ask = reading.ask();
    const base = { kinds: [1059], '#p': [o.me] };
    // Until what waited on the relay is read, my AI's asks to send wait: another of my devices may
    // have handled them already, or changed the settings they are sent with.
    o.hold();
    const stopped = () => disposed || sub !== s;
    // The older pages, one subscription each. The relay answers at most 1,000 envelopes, newest first.
    const page = (range: Range) =>
      new Promise<Page>((resolve) => {
        const events: Page['events'] = [];
        const heard = hearAnswer({
          ms: quiet,
          answered: () => {
            // A copy: what a subscription that did not close still sends must not move the place reached.
            const got = events.slice();
            // The next page is asked for once this one is opened.
            afterThese(() => resolve({ events: got, closed: null }));
            q.close();
          },
          failed: (why, late) => {
            if (!late) return resolve({ events, closed: why });
            q.close();
            // What arrived in time counts, as the newest part of the answer.
            const got = events.slice();
            if (!got.length) {
              resolve({ events: got, closed: why });
              // Not one envelope: the connection itself may be dead.
              if (!stopped()) shut();
              return;
            }
            afterThese(() => resolve({ events: got, closed: null, partial: true }));
          },
        });
        const q = pool.subscribe(relays, { ...base, ...range }, {
          onauth,
          onevent: (ev) => {
            events.push({ id: ev.id, created_at: ev.created_at });
            heard.beat();
            take(ev);
          },
          ...heard,
        });
      });
    const heard = hearFirst({
      ms: quiet,
      answered: (first) => {
        if (stopped()) return;
        const at = Date.now();
        // Read on once the first answer is opened.
        afterThese(() => {
          void ask.read(first, page, { stopped }).then((all) => {
            if (stopped()) return;
            // A page was refused or did not come: go on later, and the asks stay held.
            if (!all) return openAfter(o.retryMs);
            quiet = initial;
            afterThese(() => {
              o.synced(at);
              if (stopped()) return;
              o.release();
            });
          });
        });
      },
      // Not one envelope: the connection itself may be dead. Closed, and the `onclose` below asks again.
      // While the connection is still being made, the subscription is not on it yet and its `onclose` is
      // not called: ask again from here too.
      silent: () => {
        if (stopped()) return;
        shut();
        openAfter(2000);
      },
    });
    const s = pool.subscribe(relays, ask.since === undefined ? base : { ...base, since: ask.since }, {
      onauth,
      onevent: (ev) => {
        heard.onevent(ev);
        take(ev);
      },
      // Connected (again): send what is waiting, and read the older envelopes.
      oneose: () => {
        o.connected();
        heard.oneose();
      },
      onclose: (reasons) => {
        heard.onclose(reasons);
        if (!stopped()) openAfter(2000);
      },
    });
    sub = s;
  };
  return {
    /** The app came back to the screen or the network returned: another line, maybe. */
    open() {
      quiet = initial;
      open();
    },
    /** No more asking: the account is closed. */
    dispose() {
      disposed = true;
      retry.clear();
      sub?.close();
    },
  };
}
