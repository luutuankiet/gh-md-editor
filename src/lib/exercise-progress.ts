// What the exercises home tab shows about progress: streak, activity and
// badges, all worked out from the dates exercises were finished on.
// Days are the reader's own calendar days, so this runs in the page.

export type Win = { ts: string; name: string; topic: string; firstTry: boolean };
export type Badge = { icon: string; label: string; have: number; need: number };
export type Progress = {
  total: number; today: number; week: number; firstTry: number;
  streak: number; best: number; keptToday: boolean;
  weeks: { key: string; label: string; count: number; future: boolean }[][];
  earned: Badge[]; next: Badge | null;
};

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Noon, so a clock change never lands a step on the wrong day.
const shift = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 12);

const WEEKS = 16;

export function progressOf(wins: Win[], topicsDone: number, now = new Date()): Progress {
  const perDay = new Map<string, number>();
  for (const w of wins) {
    const at = new Date(w.ts);
    if (Number.isNaN(at.getTime())) continue;
    perDay.set(dayKey(at), (perDay.get(dayKey(at)) ?? 0) + 1);
  }
  const on = (d: Date) => perDay.get(dayKey(d)) ?? 0;

  // Today not done yet does not break a streak: there is still time.
  const today = on(now);
  let streak = 0;
  for (let d = today ? now : shift(now, -1); on(d); d = shift(d, -1)) streak++;

  let best = 0;
  for (const key of perDay.keys()) {
    const [y, m, day] = key.split('-').map(Number);
    const start = new Date(y, m - 1, day, 12);
    if (on(shift(start, -1))) continue;
    let run = 0;
    for (let d = start; on(d); d = shift(d, 1)) run++;
    best = Math.max(best, run);
  }

  // Columns are weeks, Monday first; the last one holds today.
  const monday = shift(now, -((now.getDay() + 6) % 7));
  const weeks = Array.from({ length: WEEKS }, (_, w) => Array.from({ length: 7 }, (_, i) => {
    const d = shift(monday, (w - WEEKS + 1) * 7 + i);
    const count = on(d);
    const day = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    return { key: dayKey(d), label: `${day}: ${count || 'none'} finished`, count, future: dayKey(d) > dayKey(now) };
  }));
  const week = weeks[WEEKS - 1].reduce((n, d) => n + d.count, 0);

  const firstTry = wins.filter((w) => w.firstTry).length;
  const ladder = (icon: string, have: number, steps: number[], name: (n: number) => string): Badge[] =>
    steps.map((need) => ({ icon, label: name(need), have, need }));
  const all = [
    ...ladder('🎯', wins.length, [1, 5, 10, 25, 50, 100, 200], (n) => (n === 1 ? 'First exercise done' : `${n} exercises done`)),
    ...ladder('🔥', best, [3, 7, 14, 30, 60, 100], (n) => `${n} days in a row`),
    ...ladder('⚡', firstTry, [3, 10, 25, 50], (n) => `${n} first-check passes`),
    ...ladder('🏆', topicsDone, [1, 3, 5, 10, 20], (n) => (n === 1 ? 'First exercise folder finished' : `${n} exercise folders finished`)),
  ];
  const earned = all.filter((b) => b.have >= b.need);
  // A streak badge counts from the running streak, not from an old best one.
  const open = all.filter((b) => b.have < b.need).map((b) => (b.icon === '🔥' ? { ...b, have: streak } : b));
  const next = open.sort((a, b) => (a.need - a.have) - (b.need - b.have) || b.have / b.need - a.have / a.need)[0] ?? null;

  return { total: wins.length, today, week, firstTry, streak, best, keptToday: today > 0, weeks, earned, next };
}
