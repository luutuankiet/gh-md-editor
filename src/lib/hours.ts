// How every total of logged time is written. Rounded down, so that a sum never looks larger
// than it is; never days, and never a count of timers.

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');

function split(ms: number): { h: number; min: number } | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const minutes = Math.floor(ms / 60_000);
  return { h: Math.floor(minutes / 60), min: minutes % 60 };
}

function withMinutes(h: number, min: number): string {
  if (h === 0) return min === 0 ? 'under 1 min' : `${min} min`;
  return min === 0 ? `${thousands(h)} h` : `${thousands(h)} h ${String(min).padStart(2, '0')} min`;
}

/** `25 min`, `1 h 05 min`, `42 h`, `1,240 h`. Empty at zero: the caller says `No time yet` where a line must stay. */
export function hours(ms: number): string {
  const t = split(ms);
  if (!t) return '';
  return t.h >= 10 ? `${thousands(t.h)} h` : withMinutes(t.h, t.min);
}

/** The same with its minutes at any size, for a tooltip: `42 h 17 min`. */
export function hoursExact(ms: number): string {
  const t = split(ms);
  return t ? withMinutes(t.h, t.min) : '';
}
