// Adds up the time of the pomodoro timer, per item, day and month. Pure, so that the server,
// a page and the CLI use the same sums. An item's row holds only its own time; adding up
// parents belongs to whoever has the Map's graph.
//
// Days are those of the place where a block started (`tz`), so a trip never moves old days.

const DAY_MS = 86_400_000;

// `<kind>|<id>`, or `none` for time that was not assigned. A set, a roadmap and a tree item
// may share an id, so the kind is part of it.
export const itemKey = (kind, id) => (kind === null ? 'none' : `${kind}|${id}`);

export const dayOf = (at, tz) => new Date(at + tz * 60_000).toISOString().slice(0, 10);

// A part → [[day, ms]], split at midnight. `ms` can differ from end minus start after a
// correction by hand; it is then shared out by the length of each piece.
export function splitDays({ start, end, ms }, tz) {
  const out = [];
  let given = 0;
  for (let from = start; from < end || out.length === 0;) {
    const shifted = from + tz * 60_000;
    const until = Math.min(end, from + DAY_MS - (((shifted % DAY_MS) + DAY_MS) % DAY_MS));
    const upTo = until >= end ? ms : Math.round((ms * (until - start)) / (end - start));
    out.push([dayOf(from, tz), upTo - given]);
    given = upTo;
    if (until >= end) break;
    from = until;
  }
  return out;
}

const add = (sums, key, ms) => sums.set(key, (sums.get(key) ?? 0) + ms);

// One block's time → Map of item → {kind, id, name, ms, first, last, days}
function shares(block) {
  const out = new Map();
  if (block.kind !== 'focus') return out;
  for (const part of block.parts) {
    const key = itemKey(part.kind, part.id);
    const row = out.get(key) ?? { kind: part.kind, id: part.id, name: part.name, ms: 0, first: part.start, last: part.end, days: new Map() };
    if (part.end >= row.last) Object.assign(row, { last: part.end, name: part.name });
    row.first = Math.min(row.first, part.start);
    row.ms += part.ms;
    for (const [day, ms] of splitDays(part, block.tz)) add(row.days, day, ms);
    out.set(key, row);
  }
  return out;
}

function monthsOf(days) {
  const months = new Map();
  for (const [day, ms] of days) add(months, day.slice(0, 7), ms);
  return months;
}

function sumUp(rows) {
  const sum = { kind: null, id: null, name: null, ms: 0, first: null, last: null, days: new Map() };
  for (const row of rows) {
    if (sum.last === null || row.last >= sum.last) Object.assign(sum, { kind: row.kind, id: row.id, name: row.name, last: row.last });
    sum.first = sum.first === null ? row.first : Math.min(sum.first, row.first);
    sum.ms += row.ms;
    for (const [day, ms] of row.days) add(sum.days, day, ms);
  }
  return { ...sum, months: monthsOf(sum.days) };
}

// Totals that follow the blocks. `update(blocks)` takes the `blocks` of the store's read(), and
// only looks at those that are another object than last time. Recorded time only: the open part
// of a running timer is not in it.
export function createTotals() {
  const seen = new Map();   // block key → {block, items}
  const byItem = new Map(); // item → Map of block key → its share
  const sums = new Map();   // item → summed row, made when asked for

  function forget(key) {
    for (const item of seen.get(key)?.items ?? []) {
      byItem.get(item).delete(key);
      if (byItem.get(item).size === 0) byItem.delete(item);
      sums.delete(item);
    }
    seen.delete(key);
  }

  function update(blocks) {
    for (const key of [...seen.keys()]) if (!Object.hasOwn(blocks, key)) forget(key);
    for (const [key, block] of Object.entries(blocks)) {
      if (seen.get(key)?.block === block) continue;
      forget(key);
      const found = shares(block);
      seen.set(key, { block, items: [...found.keys()] });
      for (const [item, row] of found) {
        if (!byItem.has(item)) byItem.set(item, new Map());
        byItem.get(item).set(key, row);
        sums.delete(item);
      }
    }
  }

  // → {kind, id, name, ms, first, last, days, months}, or null without time. `name` is the
  // latest; `days` and `months` are Maps of `2026-12-23` and `2026-12` to ms.
  function item(kind, id) {
    const key = itemKey(kind, id);
    if (!byItem.has(key)) return null;
    if (!sums.has(key)) sums.set(key, sumUp(byItem.get(key).values()));
    return sums.get(key);
  }

  const all = () => [...byItem.values()].map((rows) => item(...idOf(rows)));
  const idOf = (rows) => { const { kind, id } = rows.values().next().value; return [kind, id]; };

  // One plain row per item, for a page. `month` is the reader's current one, as `2026-12`.
  const rows = (month) => all().map(({ kind, id, name, ms, first, last, months }) => ({ kind, id, name, ms, month: months.get(month) ?? 0, first, last }));

  // Everything together → {ms, first, last, days, months}.
  function total() {
    const { ms, first, last, days, months } = sumUp(all());
    return { ms, first, last, days, months };
  }

  return { update, item, rows, total };
}
