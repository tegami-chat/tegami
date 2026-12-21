// The time, the date and the runs of a chat (shared by the chat screen and the phone AI chat).
// Dates are the device's local time. Lists are newest first, as the chat's list is (inverted).

const WEEKDAY = ['日', '月', '火', '水', '木', '金', '土'];

/** The clock as the chat shows it: 24 hours, the hour not padded ("0:41", "23:07"). */
export function clockText(at: number): string {
  const d = new Date(at * 1000);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** One number per calendar day (local), so two times on the same day are equal. */
export function dayKey(at: number): number {
  const d = new Date(at * 1000);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

/** The label of a day: 今日, 昨日, 12/19(土), and with the year when it is not this year: 2025/12/19(金). */
export function dayLabel(at: number, now: number = Date.now() / 1000): string {
  const d = new Date(at * 1000);
  const n = new Date(now * 1000);
  const key = dayKey(at);
  if (key === dayKey(now)) return '今日';
  const yesterday = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
  if (key === yesterday.getFullYear() * 10000 + (yesterday.getMonth() + 1) * 100 + yesterday.getDate()) return '昨日';
  const md = `${d.getMonth() + 1}/${d.getDate()}(${WEEKDAY[d.getDay()]})`;
  return d.getFullYear() === n.getFullYear() ? md : `${d.getFullYear()}/${md}`;
}

/** Milliseconds until the next local midnight (the labels 今日 and 昨日 change then). */
export function msToMidnight(nowMs: number = Date.now()): number {
  const n = new Date(nowMs);
  return new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1).getTime() - nowMs;
}

export type RunItem = { id?: string; at: number; from: string; call?: unknown; notice?: unknown };
export type RunInfo = {
  /** A new day starts here: the date label goes above. */
  day: boolean;
  /** The first message of a run (same sender, same minute): the avatar, the name and the tail go here. */
  first: boolean;
};

/**
 * For a list newest first: which items start a day and which start a run. A run goes on while the
 * sender and the minute are the same and no date, call or notice is between. `breaks` lists ids
 * that always start a run.
 */
export function chatRuns(items: readonly RunItem[], breaks?: ReadonlySet<string>): RunInfo[] {
  return items.map((m, i) => {
    const older = items[i + 1];
    const day = !older || dayKey(older.at) !== dayKey(m.at);
    const plain = (x: RunItem) => !x.call && !x.notice;
    const continues =
      !!older &&
      !day &&
      plain(m) &&
      plain(older) &&
      older.from === m.from &&
      clockText(older.at) === clockText(m.at) &&
      !(m.id && breaks?.has(m.id));
    return { day, first: !continues };
  });
}

/** The space above an item: a day label has more room, a run's later messages sit close. */
export function spaceAbove(r: RunInfo): number {
  return r.day ? 14 : r.first ? 12 : 6;
}
