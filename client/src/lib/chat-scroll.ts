// What the chat's list is doing while the person scrolls: the date that floats at the top only
// while it moves, and whether the button back to the newest message shows. Kept outside React
// state so a scroll event never redraws the whole chat (only the two small parts listening).

/** How far up (points from the newest message) the button back to the bottom appears. */
export const AWAY_PX = 300;
/** The floating date goes this long after the scrolling stops. */
export const FLOAT_HIDE_MS = 800;
/** The list settles for this long after the chat opens or a new message comes: its scroll events are not the person's. */
export const QUIET_MS = 400;

/** The space above a day label inside its row (spaceAbove of a day in chat-time.ts). */
const DAY_SPACE = 14;

export type ScrollState = {
  /** The list moved a moment ago (a person scrolled it). */
  moving: boolean;
  /** The index of the topmost message in view (the list is newest first, so the largest index), or -1. */
  top: number;
  /** That message is fully in view. */
  topFull: boolean;
  /** Far enough from the newest message that the button shows. */
  away: boolean;
};

type Token = { index: number | null; isViewable: boolean };

export function createScrollBus(now: () => number = Date.now) {
  let state: ScrollState = { moving: false, top: -1, topFull: false, away: false };
  const listeners = new Set<() => void>();
  let lastY = 0;
  let quietUntil = now() + QUIET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (patch: Partial<ScrollState>) => {
    const next = { ...state, ...patch };
    if (next.moving === state.moving && next.top === state.top && next.topFull === state.topFull && next.away === state.away) return;
    state = next;
    listeners.forEach((l) => l());
  };
  const maxIndex = (tokens: Token[]) =>
    tokens.reduce((m, t) => (t.isViewable && t.index !== null && t.index > m ? t.index : m), -1);
  let anyTop = -1;
  let fullTop = -1;
  return {
    get: () => state,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    /** The list's onScroll. y is the offset from the newest message. */
    onScroll(y: number) {
      const moved = Math.abs(y - lastY) >= 1;
      lastY = y;
      const patch: Partial<ScrollState> = { away: y > AWAY_PX };
      // Opening the chat or a new message makes the list settle: that is not a scroll.
      if (moved && now() >= quietUntil) {
        patch.moving = true;
        clearTimeout(timer);
        timer = setTimeout(() => set({ moving: false }), FLOAT_HIDE_MS);
      }
      set(patch);
    },
    /** The chat just opened, or a new message came: the list moving now is not the person scrolling. */
    quiet(ms: number = QUIET_MS) {
      quietUntil = Math.max(quietUntil, now() + ms);
    },
    /** onViewableItemsChanged for the config that counts any part of a row in view. */
    onAnyViewable(tokens: Token[]) {
      anyTop = maxIndex(tokens);
      set({ top: anyTop, topFull: anyTop >= 0 && anyTop === fullTop });
    },
    /** The same for the config that counts only rows fully in view. */
    onFullViewable(tokens: Token[]) {
      fullTop = maxIndex(tokens);
      set({ topFull: anyTop >= 0 && anyTop === fullTop });
    },
    dispose() {
      clearTimeout(timer);
      listeners.clear();
    },
  };
}

/** Browser: finds the topmost row in view from the page itself (rows carry data-row, the newest is 0). */
export function reportTopRow(node: HTMLElement | undefined, bus: ReturnType<typeof createScrollBus>) {
  if (!node) return;
  const edge = node.getBoundingClientRect().top;
  let top = -1;
  let rowTop = 0;
  node.querySelectorAll<HTMLElement>('[data-row]').forEach((el) => {
    const box = el.getBoundingClientRect();
    const index = Number(el.dataset.row);
    if (box.bottom > edge + 1 && index > top) {
      top = index;
      rowTop = box.top;
    }
  });
  const token = top < 0 ? [] : [{ index: top, isViewable: true }];
  // The space above a day label may be out of view; the label itself may not.
  bus.onFullViewable(rowTop >= edge - DAY_SPACE ? token : []);
  bus.onAnyViewable(token);
}
