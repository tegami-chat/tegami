// What of the mailbox is still to be read, over all the connections of one open account.
//
// The relay answers one REQ with the newest envelopes, and older ones are asked for page by page
// (catch-up.ts). A page can be refused and a connection can drop before the last one. So the place
// reached is kept until the end was seen, and the next connection goes on from there. It is kept in
// memory only: a new start reads the whole mailbox again.

import { catchUp, type Page } from './catch-up';

/** A later connection asks for this much: the time on an envelope is up to 2 days back. */
const WINDOW_SECONDS = 3 * 86400;
/** An end of answer reported after this long is the pool's time limit, not the relay's answer. */
export const ANSWER_MS = 30_000;

/**
 * Callbacks for one subscription of the pool. The pool reports the end of the stored events also when the
 * relay refused or could not be reached (before it calls `onclose`), and after its own time limit. `answered`
 * is called for the relay's own end only, `failed` otherwise. `late`: the time limit, so the subscription is
 * still open and nothing else will tell.
 */
export function hearAnswer(h: { answered: () => void; failed: (why: string, late?: boolean) => void; ms?: number }) {
  const asked = Date.now();
  let answered = false;
  let closed = false;
  return {
    oneose: () =>
      queueMicrotask(() => {
        if (closed) return;
        // 100ms: a timer may fire a little early by the clock.
        if (Date.now() - asked >= (h.ms ?? ANSWER_MS) - 100) return h.failed('no answer', true);
        answered = true;
        h.answered();
      }),
    onclose: (reasons: { reason: string }[]) => {
      closed = true;
      if (!answered) h.failed(reasons.map((r) => r.reason).join(' ') || 'closed');
    },
  };
}

/**
 * The callbacks of the app's own subscription: the envelopes of the first answer, then what to do. An answer
 * cut off by the time limit is the newest part of the whole one, so reading goes on from what arrived.
 * With nothing arrived, `again`. When the subscription is closed, the caller asks again by itself.
 */
export function hearFirst(h: { answered: (head: Page['events']) => void; again: () => void; ms?: number }) {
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
      if (!head.length) return h.again();
      answered = true;
      h.answered(head.slice());
    },
  });
  return {
    onevent: (ev: Page['events'][number]) => {
      if (!answered) head.push({ id: ev.id, created_at: ev.created_at });
    },
    oneose: heard.oneose,
    onclose: heard.onclose,
  };
}

/** One timer for asking again. Of two times asked for, the earlier one stands. */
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
      if (Date.now() + ms >= due) return;
      clear();
      due = Date.now() + ms;
      timer = setTimeout(() => {
        due = Infinity;
        run();
      }, ms);
    },
  };
}

/** `work`, given up only when nothing has moved for `ms`: `movedAt` says when something last did. */
export function whileMoving<T>(work: Promise<T>, movedAt: () => number, ms: number): Promise<T> {
  const began = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<never>((_, fail) => {
    const look = () => {
      const left = Math.max(began, movedAt()) + ms - Date.now();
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
