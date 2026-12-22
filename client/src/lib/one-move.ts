// One tap, one screen. Taps made while the app is busy arrive together afterwards, and each would open a screen
// on top of the last. So once a screen is asked for, further taps are ignored until it is in front, and for a
// moment after that the taps from the screen below (`from`) still are. The new screen answers at once.

/** A move that leads nowhere (to the screen already in front) stops blocking after this long. */
const GIVE_UP_MS = 2000;
/** After a new screen is in front: how long late taps on the old one may still arrive. */
const SETTLE_MS = 1000;

export function createOneMove(now: () => number = Date.now) {
  let last: unknown;
  let blockedUntil = 0;
  let moving = false;
  return {
    /** Whether a tap on the screen `from` may open another one now. A yes counts as the start of the move. */
    claim(from: unknown): boolean {
      if (now() < blockedUntil && (moving || from === last)) return false;
      last = from;
      moving = true;
      blockedUntil = now() + GIVE_UP_MS;
      return true;
    },
    /** Another screen is in front. Going back is never followed by a wait: only our own move is. */
    arrived() {
      blockedUntil = moving ? now() + SETTLE_MS : 0;
      moving = false;
    },
  };
}

const move = createOneMove();
export const claimMove = move.claim;
export const screenArrived = move.arrived;
