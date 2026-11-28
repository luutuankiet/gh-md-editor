// A line-first diff for @codemirror/merge, passed as `diffConfig.override`.
//
// The package's own diff works on characters and protects itself with
// `scanLimit` (500 by default): once the span between the first and the last
// change passes about 16,000 characters it stops looking and reports the whole
// span as one change. A 3,000-line file edited in ten places then shows as
// fully deleted and re-inserted. Raising `scanLimit` does not help: spans in
// the middle band fall into its "crude" matcher, which `timeout` does not
// bound, and a 1,000-line rewrite then takes about 30 seconds on the main thread.
//
// So diff the way git does. Each line, newline included, becomes one token
// (one UTF-16 unit), the token strings are diffed, and only the changed hunks
// are diffed again by character with the package defaults. Unchanged tokens
// are identical strings, so the gaps between the returned changes always
// match on both sides.
import { diff, Change } from '@codemirror/merge';

// Token-level limits. A 50,000-line file with scattered edits needs the full
// search; `timeout` caps a dense rewrite, where the search falls back to one
// large hunk instead of hanging.
const LINE_CONFIG = { scanLimit: 100_000, timeout: 300 };
// Above this many distinct lines the tokens no longer fit in one UTF-16 unit.
const MAX_TOKENS = 0xffff;

function tokenize(s: string, ids: Map<string, number>, starts: number[]): string | null {
  let out = '';
  let pos = 0;
  while (pos < s.length) {
    const nl = s.indexOf('\n', pos);
    const end = nl < 0 ? s.length : nl + 1;
    const line = s.slice(pos, end);
    let id = ids.get(line);
    if (id === undefined) {
      if (ids.size >= MAX_TOKENS) return null;
      id = ids.size;
      ids.set(line, id);
    }
    starts.push(pos);
    out += String.fromCharCode(id);
    pos = end;
  }
  starts.push(s.length);
  return out;
}

export function lineDiff(a: string, b: string): readonly Change[] {
  const ids = new Map<string, number>();
  const startsA: number[] = [];
  const startsB: number[] = [];
  const ta = tokenize(a, ids, startsA);
  const tb = ta === null ? null : tokenize(b, ids, startsB);
  if (ta === null || tb === null) return diff(a, b, { scanLimit: 500 });
  const out: Change[] = [];
  for (const c of diff(ta, tb, LINE_CONFIG)) {
    const fromA = startsA[c.fromA], toA = startsA[c.toA];
    const fromB = startsB[c.fromB], toB = startsB[c.toB];
    if (fromA === toA || fromB === toB) {
      out.push(new Change(fromA, toA, fromB, toB));
      continue;
    }
    for (const d of diff(a.slice(fromA, toA), b.slice(fromB, toB), { scanLimit: 500 })) {
      out.push(new Change(d.fromA + fromA, d.toA + fromA, d.fromB + fromB, d.toB + fromB));
    }
  }
  return out;
}

export const lineDiffConfig = { override: lineDiff };
