// The line of envelopes waiting to be opened.
//
// Opening one (two key agreements and two signatures) keeps the phone's JavaScript busy for tens of milliseconds,
// and the relay hands out the whole mailbox at every start. Opened back to back, nothing the person taps is
// answered until the last one is done. So they are opened in order, a few milliseconds' worth at a time, and the
// app gets to answer taps and draw in between.

/** How long to work before letting the app do something else. */
const SLICE_MS = 8;
/** The pause between two slices: about one frame. */
const PAUSE_MS = 16;

type Options = {
  /** True when nobody is looking (a hidden browser tab slows its timers down to one a second or less): no pauses. */
  hidden?: () => boolean;
  now?: () => number;
  later?: (fn: () => void) => void;
};

export function createInbox({ hidden = () => false, now = Date.now, later = (fn) => void setTimeout(fn, PAUSE_MS) }: Options = {}) {
  let jobs: (() => void)[] = [];
  let resting = false;
  let working = false;
  let closed = false;
  // Time used since the last pause. Envelopes that come one by one, back to back, share one slice.
  let used = 0;
  let stopped = -Infinity;
  const work = () => {
    if (working || closed) return;
    working = true;
    const start = now();
    if (start - stopped >= PAUSE_MS) used = 0;
    let done = 0;
    while (done < jobs.length && !closed && (hidden() || used + now() - start < SLICE_MS)) {
      try {
        jobs[done++]();
      } catch {
        // One bad envelope must not hold up the others.
      }
    }
    jobs = jobs.slice(done);
    working = false;
    stopped = now();
    used += stopped - start;
    // A used-up slice is followed by a pause even when the line is empty: the next envelope may be on its way.
    if (closed || (!jobs.length && used < SLICE_MS)) return;
    resting = true;
    later(() => {
      resting = false;
      used = 0;
      work();
    });
  };
  return {
    /** Does the job in its turn: at once when the line is empty and no pause is running. */
    add(job: () => void) {
      if (closed) return;
      jobs.push(job);
      if (!resting || hidden()) work();
    },
    /** Drops what is waiting (the account closed). */
    close() {
      closed = true;
      jobs = [];
    },
  };
}

/** Envelopes remembered at most. The relay keeps an envelope for 30 days, and 10,000 per mailbox. */
const KEEP = 10_000;
/** Enough of an id to tell envelopes and messages apart, at a quarter of the room. */
const short = (id: string) => id.slice(0, 16);

/** Which message an envelope held (envelope id -> message id), so an envelope whose message is here is not opened again. */
export type Opened = Record<string, string>;

export function rememberOpened(opened: Map<string, string>, wrapId: string, messageId: string) {
  opened.set(short(wrapId), short(messageId));
  if (opened.size > KEEP) opened.delete(opened.keys().next().value!);
}

/** The short ids of the messages on this device, for alreadyOpened. */
export const shortIds = (messages: { id: string }[]) => new Set(messages.map((m) => short(m.id)));

/** True only while the message is still here: one that is gone (a restored or cleared device) is opened again. */
export function alreadyOpened(opened: Map<string, string>, wrapId: string, here: Set<string>) {
  const id = opened.get(short(wrapId));
  return id !== undefined && here.has(id);
}
