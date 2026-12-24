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
 * is called for the relay's own end only, `failed` otherwise.
 */
export function hearAnswer(h: { answered: () => void; failed: (why: string) => void; ms?: number }) {
  const asked = Date.now();
  let answered = false;
  let closed = false;
  return {
    oneose: () =>
      queueMicrotask(() => {
        if (closed) return;
        // 100ms: a timer may fire a little early by the clock.
        if (Date.now() - asked >= (h.ms ?? ANSWER_MS) - 100) return h.failed('no answer');
        answered = true;
        h.answered();
      }),
    onclose: (reasons: { reason: string }[]) => {
      closed = true;
      if (!answered) h.failed(reasons.map((r) => r.reason).join(' ') || 'closed');
    },
  };
}

export type Range = { since?: number; until?: number };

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
   * (undefined: not even the first answer), and what arrived after `from` may not have been.
   */
  let left: { since?: number; until?: number; from: number } | null = { from: clock() };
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
      // Going on from a place further back: what came since that reading began is asked for first.
      const since = reached === undefined ? left.since : left.from - WINDOW_SECONDS;
      return {
        since,
        async read(head, page, opts) {
          /** Reads back from `until`. True at the end of the range. */
          const walk = async (from: number | undefined, seen: Iterable<string>, until: number, keep: boolean) => {
            let end = false;
            await catchUp({
              seen: new Set(seen),
              oldest: until,
              past: true,
              ...opts,
              onEnd: () => (end = true),
              page: async (before) => {
                const res = await page({ ...(from === undefined ? {} : { since: from }), until: before });
                if (keep && left && res.closed === null && !opts.stopped()) for (const e of res.events) left.until = Math.min(left.until!, e.created_at);
                return res;
              },
            });
            return end && !opts.stopped();
          };
          if (opts.stopped() || !left) return false;
          const oldest = Math.min(...head.map((e) => e.created_at));
          const ids = head.map((e) => e.id);
          if (reached === undefined) {
            // The first answer is the start of the unfinished read itself.
            if (head.length) {
              left.until = oldest;
              if (!(await walk(left.since, ids, oldest, true))) return false;
            }
          } else {
            if (head.length && !(await walk(since, ids, oldest, false))) return false;
            left.from = from;
            if (!(await walk(left.since, [], left.until!, true))) return false;
          }
          left = null;
          for (const resolve of waiting.splice(0)) resolve();
          return true;
        },
      };
    },
  };
}
