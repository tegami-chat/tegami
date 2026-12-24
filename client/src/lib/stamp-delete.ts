// Stamps I removed that the relay has not deleted yet. The relay limits how fast they can be deleted, so
// they are sent one at a time, and one it refused as too fast (429) is sent again after a wait: 5 seconds,
// then twice as long each time, at most a minute. One that did not reach the relay is not sent again: another
// device may add the same stamp back meanwhile, and the late deletion would remove its picture.
// Kept in memory only: what is still waiting when the app is closed stays on the relay.

const FIRST_WAIT_MS = 5_000;
const MAX_WAIT_MS = 60_000;

/** `alive`: false once the account these belong to is left, and then nothing more is sent. */
export function createStampDeletes(alive: () => boolean, sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))) {
  /** By sha256, oldest first. send answers with the HTTP status, and throws when the relay was not reached. */
  const waiting = new Map<string, () => Promise<number>>();
  let sending: { sha: string; done: Promise<unknown> } | null = null;
  let running = false;

  const run = async () => {
    running = true;
    let wait = FIRST_WAIT_MS;
    while (waiting.size && alive()) {
      const [sha, send] = waiting.entries().next().value!;
      const done = send().catch(() => 0);
      sending = { sha, done };
      const status = await done;
      sending = null;
      if (status === 429) {
        await sleep(wait);
        wait = Math.min(wait * 2, MAX_WAIT_MS);
      } else {
        // Done, or refused for a reason that sending again would not change.
        if (waiting.get(sha) === send) waiting.delete(sha);
        wait = FIRST_WAIT_MS;
      }
    }
    if (!alive()) waiting.clear();
    running = false;
  };

  return {
    add(sha: string, send: () => Promise<number>) {
      waiting.set(sha, send);
      if (!running) void run();
    },
    /** The stamp is mine again. Resolves once no request to delete it is on its way. */
    async cancel(sha: string): Promise<void> {
      waiting.delete(sha);
      if (sending?.sha === sha) await sending.done;
    },
  };
}
