// The conflict model behind the three-way merge tab: where each conflict sits
// in the result buffer and in each full version of the file, which sides the
// reader has taken for it, and how positions translate between the versions
// so the panes can scroll and align against each other line for line.
//
// Plain functions over strings, no Svelte and no view, so the tab component
// only has to decide when to call them.

import { Text } from '@codemirror/state';
import { Chunk } from '@codemirror/merge';

export type Side = 'ours' | 'theirs';
export type Span = [number, number];

export interface Region {
  // Offsets into the result buffer, marker lines included while unhandled.
  from: number;
  to: number;
  // The region exactly as git wrote it, markers and all. Reset puts this back.
  original: string;
  // Each side ends in a newline when it has content, so joining sides never
  // has to reason about line endings.
  ours: string;
  theirs: string;
  // From the diff3 ancestor section when the markers carry one, otherwise
  // mapped out of the base version; null when neither is available.
  base: string | null;
  oursLabel: string;
  theirsLabel: string;
  // Sides taken, in the order they were taken: [theirs, ours] is
  // "Accept Combination (Incoming First)".
  sel: Side[];
  ignored: boolean;
  // Edited by hand in the result; its state is then whatever the text says.
  manual: boolean;
  // Where this conflict sits in each full version, for the reference panes.
  spans: { ours: Span | null; theirs: Span | null; base: Span | null };
}

const MARKER = /^(<<<<<<<|>>>>>>>)/m;

export function parseRegions(text: string): Region[] {
  const out: Region[] = [];
  let off = 0;
  let start = -1;
  let oursLines: string[] = [];
  let baseLines: string[] | null = null;
  let theirsLines: string[] = [];
  let oursLabel = '';
  let side: 'ours' | 'base' | 'theirs' | null = null;
  const join = (ls: string[]) => (ls.length ? `${ls.join('\n')}\n` : '');
  for (const line of text.split('\n')) {
    const len = line.length + 1;
    if (line.startsWith('<<<<<<<')) {
      start = off;
      oursLines = [];
      baseLines = null;
      theirsLines = [];
      oursLabel = line.slice(7).trim();
      side = 'ours';
    } else if (side && line.startsWith('|||||||')) {
      baseLines = [];
      side = 'base';
    } else if (side && line.startsWith('=======')) {
      side = 'theirs';
    } else if (side && line.startsWith('>>>>>>>')) {
      // Clamped: a conflict that ends the file has no newline after its
      // closing marker.
      const end = Math.min(text.length, off + len);
      out.push({
        from: start,
        to: end,
        original: text.slice(start, end),
        ours: join(oursLines),
        theirs: join(theirsLines),
        base: baseLines === null ? null : join(baseLines),
        oursLabel: oursLabel || 'current',
        theirsLabel: line.slice(7).trim() || 'incoming',
        sel: [],
        ignored: false,
        manual: false,
        spans: { ours: null, theirs: null, base: null },
      });
      side = null;
    } else if (side === 'ours') oursLines.push(line);
    else if (side === 'base' && baseLines) baseLines.push(line);
    else if (side === 'theirs') theirsLines.push(line);
    off += len;
  }
  return out;
}

export function contentOf(r: Pick<Region, 'sel' | 'ignored' | 'ours' | 'theirs' | 'base' | 'original'>): string {
  if (r.ignored) return r.base ?? '';
  if (r.sel.length) return r.sel.map((s) => (s === 'ours' ? r.ours : r.theirs)).join('');
  return r.original;
}

export function isUnhandled(r: Region, result: string): boolean {
  if (r.manual) return MARKER.test(result.slice(r.from, r.to));
  return !r.sel.length && !r.ignored;
}

export function stateLabel(r: Region, result: string): string {
  if (r.manual) return isUnhandled(r, result) ? 'Manual Resolution (markers left)' : 'Manual Resolution';
  if (r.ignored) return 'Base';
  if (!r.sel.length) return 'No Changes Accepted';
  return r.sel.map((s) => (s === 'ours' ? 'Current' : 'Incoming')).join(' + ');
}

// Reads a region's state back from its text, so an undo or a hand edit that
// happens to reproduce a known resolution shows as that resolution again.
function classify(r: Region, text: string): Region {
  const base = { ...r, sel: [] as Side[], ignored: false, manual: false };
  if (text === r.original) return base;
  const tries: [Side[], boolean][] = [
    [['theirs'], false], [['ours'], false],
    [['theirs', 'ours'], false], [['ours', 'theirs'], false],
    [[], true],
  ];
  for (const [sel, ignored] of tries) {
    if (ignored && r.base === null) continue;
    if (contentOf({ ...r, sel, ignored }) === text) return { ...base, sel, ignored };
  }
  return { ...base, manual: true };
}

// Re-anchor the regions after an edit made outside the tab's own actions
// (typing, undo, a paste). One common prefix and suffix is enough: an editor
// transaction from the keyboard touches one contiguous stretch.
export function remap(prev: string, next: string, regions: Region[]): Region[] {
  if (prev === next) return regions;
  const max = Math.min(prev.length, next.length);
  let p = 0;
  while (p < max && prev.charCodeAt(p) === next.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && prev.charCodeAt(prev.length - 1 - s) === next.charCodeAt(next.length - 1 - s)) s++;
  const oldEnd = prev.length - s;
  const newEnd = next.length - s;
  const delta = newEnd - oldEnd;
  const out: Region[] = [];
  let merged: Region | null = null;
  for (const r of regions) {
    const empty = r.from === r.to;
    // Entirely before the edit, or entirely after it. An insertion exactly at
    // a boundary belongs outside, unless the region is empty and has nothing
    // else to grow from.
    if (r.to < p || (r.to === p && !(empty && p === oldEnd))) { out.push(r); continue; }
    if (r.from > oldEnd || (r.from === oldEnd && (!empty || p < oldEnd))) {
      out.push({ ...r, from: r.from + delta, to: r.to + delta });
      continue;
    }
    const from = Math.min(r.from, p);
    const to = r.to >= oldEnd ? r.to + delta : newEnd;
    if (merged) {
      // One edit across several conflicts makes them one hand-resolved block.
      merged.to = Math.max(merged.to, to);
      merged.manual = true;
      continue;
    }
    merged = { ...r, from, to };
    out.push(merged);
  }
  if (merged) {
    const i = out.indexOf(merged);
    out[i] = merged.manual ? { ...merged, sel: [], ignored: false } : classify(merged, next.slice(merged.from, merged.to));
  }
  return out;
}

// One tab action on one region: splice its new content into the buffer and
// shift every later region by the size change.
export function applyRegion(result: string, regions: Region[], i: number, patch: Partial<Pick<Region, 'sel' | 'ignored' | 'manual'>>): { result: string; regions: Region[]; change: { from: number; to: number; insert: string } } {
  const r = { ...regions[i], ...patch };
  if (patch.sel || patch.ignored !== undefined) r.manual = false;
  const insert = contentOf(r);
  const change = { from: r.from, to: r.to, insert };
  const delta = insert.length - (r.to - r.from);
  r.to = r.from + insert.length;
  const next = regions.map((x, k) => (k === i ? r : k > i ? { ...x, from: x.from + delta, to: x.to + delta } : x));
  return { result: result.slice(0, change.from) + insert + result.slice(change.to), regions: next, change };
}

// Split as EditorState splits a doc, so chunk positions match the editors.
export const toText = (s: string) => Text.of(s.split(/\r\n?|\n/));

export function chunksOf(a: string, b: string): readonly Chunk[] {
  return Chunk.build(toText(a), toText(b));
}

// Translate a position in document A to document B through their diff.
// Outside a changed chunk the text is identical, so the translation is exact;
// inside one it lands the same distance into the other side's chunk, clamped,
// which is close enough to keep a scrolled line in the same neighbourhood.
export function mapPos(chunks: readonly Chunk[], pos: number, aToB: boolean, lenB: number): number {
  let d = 0;
  for (const c of chunks) {
    const fa = aToB ? c.fromA : c.fromB;
    const ta = aToB ? c.toA : c.toB;
    const fb = aToB ? c.fromB : c.fromA;
    const tb = aToB ? c.toB : c.toA;
    if (pos < fa) break;
    if (pos < ta) return Math.min(lenB, fb + Math.min(pos - fa, Math.max(0, tb - fb - 1)));
    d = tb - ta;
  }
  return Math.max(0, Math.min(lenB, pos + d));
}

// Where each conflict sits inside each full version. The side texts came out
// of those versions verbatim, so an exact forward search places them; an
// empty side is placed just after the last unchanged line before the
// conflict, which is where its missing lines would have been.
export function placeSpans(regions: Region[], fileText: string, ours: string | null, theirs: string | null, base: string | null) {
  const locate = (doc: string, needle: string, from: number): Span | null => {
    let i = doc.indexOf(needle, from);
    if (i < 0) i = doc.indexOf(needle);
    return i < 0 ? null : [i, i + needle.length];
  };
  const anchorAfter = (doc: string, ctx: string, from: number): Span => {
    if (!ctx) return [from, from];
    const i = doc.indexOf(ctx, from);
    const at = i < 0 ? from : i + ctx.length;
    return [at, at];
  };
  const pos = { ours: 0, theirs: 0, base: 0 };
  const oursToBase = ours !== null && base !== null ? chunksOf(ours, base) : null;
  let prevEnd = 0;
  for (const r of regions) {
    const between = fileText.slice(prevEnd, r.from).split('\n').filter((l) => l.trim());
    const ctx = between.length ? `${between[between.length - 1]}\n` : '';
    const place = (doc: string | null, needle: string | null, key: 'ours' | 'theirs' | 'base'): Span | null => {
      if (doc === null || needle === null) return null;
      const sp = needle ? locate(doc, needle, pos[key]) : anchorAfter(doc, ctx, pos[key]);
      if (sp) pos[key] = sp[1];
      return sp;
    };
    r.spans.ours = place(ours, r.ours, 'ours');
    r.spans.theirs = place(theirs, r.theirs, 'theirs');
    if (r.base !== null) r.spans.base = place(base, r.base, 'base');
    else if (oursToBase && base !== null && r.spans.ours) {
      // No ancestor section in the markers: carry this branch's span over to
      // the base version through their diff, which is also what makes Ignore
      // possible without the diff3 conflict style.
      const a = mapPos(oursToBase, r.spans.ours[0], true, base.length);
      const b = Math.max(a, mapPos(oursToBase, r.spans.ours[1], true, base.length));
      const lineStart = base.lastIndexOf('\n', a - 1) + 1;
      const endNl = b > 0 && base[b - 1] !== '\n' ? base.indexOf('\n', b) : b - 1;
      const end = endNl < 0 ? base.length : endNl + 1;
      r.spans.base = [lineStart, Math.max(lineStart, end)];
      r.base = base.slice(lineStart, Math.max(lineStart, end));
      pos.base = r.spans.base[1];
    }
    prevEnd = r.to;
  }
}

// Line ranges of B that differ from A, for tinting a side against the base.
export function changedRanges(a: string, b: string): Span[] {
  return chunksOf(a, b).filter((c) => c.toB > c.fromB).map((c) => [c.fromB, Math.min(b.length, c.endB)] as Span);
}

// Hatched spacer rows that keep Incoming and Current level with each other:
// wherever a changed chunk is shorter on one side, that side gets the
// difference as blank rows after it.
export interface Filler { pos: number; lines: number; atEnd: boolean }

export function fillersFor(a: string, b: string): { a: Filler[]; b: Filler[] } {
  const ta = toText(a);
  const tb = toText(b);
  // A chunk's end is one past its last line's newline, so `to - 1` sits on
  // that last line (and may equal the document length at the very end).
  const lines = (t: Text, from: number, to: number) => (to <= from ? 0 : t.lineAt(Math.min(to - 1, t.length)).number - t.lineAt(from).number + 1);
  const out = { a: [] as Filler[], b: [] as Filler[] };
  for (const c of chunksOf(a, b)) {
    const na = lines(ta, c.fromA, c.toA);
    const nb = lines(tb, c.fromB, c.toB);
    if (na === nb) continue;
    const put = (list: Filler[], t: Text, to: number, n: number) => {
      const atEnd = to > t.length;
      list.push({ pos: atEnd ? t.length : to, lines: n, atEnd });
    };
    if (na < nb) put(out.a, ta, c.toA, nb - na);
    else put(out.b, tb, c.toB, na - nb);
  }
  return out;
}
