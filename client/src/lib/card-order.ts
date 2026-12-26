// Which of a friend's profile cards holds. A card carries only the sender's own time, and the relay hands
// old cards out again, in any order. With a clock that runs ahead, "newest time wins" would let one card
// shut out every later one, so cards go into two columns: ordinary ones and ones from the future. The mark
// against AIs holds when either column has it: losing a mark by mistake is worse than keeping one.
// A column from the future is dropped only by an ordinary card made after that future card arrived.
// No imports: the tests run this file as it is.

/** A card at most this far in the future is an ordinary one (seconds). */
export const AHEAD_SLACK = 60;
/** How many cards from the future are remembered by id. */
export const AHEAD_IDS = 20;

export type CardClock = {
  /** Cards from the future that were taken in (first 16 characters of the id), oldest first. */
  ids: { id: string; at: number }[];
  /** The newest time among the ids forgotten because of the limit. */
  lost?: number;
  /** The newest card from the future. While it is there, the record's time is when it arrived. */
  ahead?: { at: number; noai?: true };
  /** The newest ordinary card while `ahead` is there. */
  usual?: { at: number; noai?: true };
};

/** What a record keeps of the cards: a friend's (at is cardAt there) or a stranger's. */
export type CardRecord = { at?: number; noai?: true; clock?: CardClock };

type Column = { at: number; noai?: true };
/** The record taken apart: the ordinary column, the one from the future, and when the latter arrived. */
type Parts = { usual: Column; ahead?: Column; got: number; ids: CardClock['ids']; lost?: number };

const column = (at: number, noai: boolean | undefined): Column => (noai ? { at, noai: true } : { at });

/**
 * The record with its times made sane: the same object when nothing is off. Records are passed through this
 * when they are loaded, too (and saved), so that the time of arrival does not move on with every load.
 */
export function settleCard<R extends CardRecord>(rec: R, now: number): R {
  const ahead = rec.clock?.ahead;
  // My own clock ran ahead when the card arrived.
  if (ahead) return (rec.at ?? 0) > now ? { ...rec, at: now } : rec;
  // A record of an earlier version, which kept the time of a card from the future as it was.
  if ((rec.at ?? 0) <= now + AHEAD_SLACK) return rec;
  return { ...rec, at: now, clock: { ...rec.clock, ids: rec.clock?.ids ?? [], ahead: column(rec.at!, rec.noai) } };
}

function partsOf(rec: CardRecord, now: number): Parts {
  const s = settleCard(rec, now);
  const ahead = s.clock?.ahead;
  let usual = ahead ? (s.clock?.usual ?? { at: 0 }) : column(s.at ?? 0, s.noai);
  // A mark put on the record from outside (a friend's move to a new key): it belongs to the ordinary column.
  if (s.noai && !usual.noai && !ahead?.noai) usual = { ...usual, noai: true };
  return { usual, ahead, got: s.at ?? 0, ids: s.clock?.ids ?? [], lost: s.clock?.lost };
}

function recordOf({ usual, ahead, got, ids, lost }: Parts): { at: number; noai?: true; clock?: CardClock } {
  const clock: CardClock = { ids, ...(lost !== undefined ? { lost } : {}) };
  if (ahead) {
    clock.ahead = ahead;
    if (usual.at || usual.noai) clock.usual = usual;
  }
  return {
    at: ahead ? got : usual.at,
    ...(usual.noai || ahead?.noai ? { noai: true as const } : {}),
    ...(ids.length || lost !== undefined || ahead ? { clock } : {}),
  };
}

/** The ids cut to the limit, the oldest forgotten first (never `keep`). */
function limited(ids: CardClock['ids'], lost: number | undefined, keep?: string): { ids: CardClock['ids']; lost?: number } {
  const sorted = [...ids].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  while (sorted.length > AHEAD_IDS) {
    const [old] = sorted.splice(sorted[0].id === keep ? 1 : 0, 1);
    lost = Math.max(lost ?? 0, old.at);
  }
  return { ids: sorted, lost };
}

/**
 * What a card that just arrived changes. null: nothing. Else what to keep in the record now; `show`: the name
 * and picture are taken from this card too. `noai` is what the card says (undefined: nothing).
 */
export function judgeCard(
  rec: CardRecord,
  card: { id: string; at: number; noai: boolean | undefined },
  now: number,
): null | { at: number; noai: boolean; clock?: CardClock; show: boolean } {
  const p = partsOf(rec, now);
  const id = card.id.slice(0, 16);
  if (p.ids.some((x) => x.id === id)) return null;
  const marked = !!(p.usual.noai || p.ahead?.noai);
  const result = (next: Parts, show: boolean) => {
    const { noai, ...out } = recordOf(next);
    return { ...out, noai: !!noai, show };
  };

  if (card.at > now + AHEAD_SLACK) {
    const known = limited([...p.ids, { id, at: card.at }], p.lost, id);
    // An older one from the future: it can only add the mark.
    if (p.ahead && card.at < p.ahead.at) {
      const ahead = card.noai === true && !p.ahead.noai ? column(p.ahead.at, true) : p.ahead;
      return result({ ...p, ...known, ahead }, false);
    }
    return result({ ...p, ...known, ahead: column(card.at, card.noai ?? p.ahead?.noai), got: now }, true);
  }

  // It may be a forgotten card from the future, handed out again after its time has passed.
  if (p.lost !== undefined && card.at <= p.lost) {
    if (card.noai !== true || marked) return null;
    return result({ ...p, usual: column(p.usual.at, true) }, false);
  }
  if (p.ahead && card.at > p.got) return result({ ...p, usual: column(card.at, card.noai ?? marked), ahead: undefined }, true);
  if (card.at < p.usual.at) return null;
  // With a card from the future there, which of the two is newer cannot be told: both marks stay in force.
  return result({ ...p, usual: column(card.at, card.noai ?? p.usual.noai) }, !p.ahead);
}

const newer = (a: Column | undefined, b: Column | undefined): Column | undefined => {
  if (!a || !b) return a ?? b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return column(a.at, a.noai || b.noai);
};

const sameRecord = (a: CardRecord, b: CardRecord) => {
  const flat = (r: CardRecord) => {
    const c = r.clock;
    const col = (x?: Column) => (x ? [x.at, !!x.noai] : null);
    return JSON.stringify([r.at ?? 0, !!r.noai, c ? [c.ids.map((x) => `${x.id}:${x.at}`).sort(), c.lost ?? null, col(c.ahead), col(c.usual)] : null]);
  };
  return flat(a) === flat(b);
};

/** What two tabs keep of the same friend, as one. `a` itself when nothing in it changes. */
export function joinCards<R extends CardRecord>(a: R, b: CardRecord, now: number): R | { at: number; noai?: true; clock?: CardClock } {
  const x = partsOf(a, now);
  const y = partsOf(b, now);
  let ahead = newer(x.ahead, y.ahead);
  let got = x.got;
  if (x.ahead && y.ahead) got = x.ahead.at === y.ahead.at ? Math.min(x.got, y.got) : x.ahead.at > y.ahead.at ? x.got : y.got;
  else if (y.ahead) got = y.got;
  // One side has dropped the column from the future, by an ordinary card made after the other side received it.
  if (!x.ahead !== !y.ahead) {
    const without = x.ahead ? y : x;
    if (without.usual.at > got) ahead = undefined;
  }
  const byId = new Map([...x.ids, ...y.ids].map((e) => [e.id, e]));
  const lost = x.lost === undefined ? y.lost : y.lost === undefined ? x.lost : Math.max(x.lost, y.lost);
  const out = recordOf({ usual: newer(x.usual, y.usual)!, ahead, got, ...limited([...byId.values()], lost) });
  return sameRecord(a, out) ? a : out;
}
