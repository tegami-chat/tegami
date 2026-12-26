// The order of turning notifications on and off, account by account (push.ts, push.native.ts). "On" takes
// several steps and also runs by itself on opening the app, so "off" can come while it is still on its way.

const offs = new Map<string, number>();
const queues = new Map<string, Promise<unknown>>();

/** Call when turning on starts. The answer turns false once the account is turned off after that call. */
export function wantedOn(account: string) {
  const at = offs.get(account) ?? 0;
  return () => (offs.get(account) ?? 0) === at;
}

/** Call when turning off starts, before anything that waits. */
export function turnedOff(account: string) {
  offs.set(account, (offs.get(account) ?? 0) + 1);
}

/**
 * Runs what tells the relay one at a time for an account, in the order asked: a removal never overtakes a
 * registration that is being sent, and a later registration comes after that removal.
 */
export function inTurn<T>(account: string, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(account) ?? Promise.resolve()).then(job);
  queues.set(account, run.catch(() => undefined));
  return run;
}

/** How long a request about notifications may take. */
const PUSH_TIMEOUT_MS = 10_000;

/**
 * Gives `run` up after 10 seconds. Without this a relay that never answers would hold the turn of its account,
 * and turning off (and logging out, which waits for it) would never end. The signal aborts a fetch; a step
 * that cannot be aborted is left behind.
 */
export function timed<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  // AbortSignal.timeout is not there on the iPhone.
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('timed out'));
    }, PUSH_TIMEOUT_MS);
  });
  return Promise.race([run(abort.signal), late]).finally(() => clearTimeout(timer));
}
