// Rows of a terminal put back together into the line they were before wrapping.
//
// xterm marks the rows it wrapped itself (`isWrapped`). A full-screen program
// such as Claude Code wraps its own text and draws each row separately, with an
// indent, so nothing marks them. There a row counts as continued when its text
// runs to the right edge and the next row starts with text.
import type { Terminal } from '@xterm/xterm';

export type Cell = { x: number; y: number };
export type Logical = {
  text: string;
  /** 1-based cell of every UTF-16 unit of `text`. */
  at: Cell[];
  /** Where rows were joined on a guess, and how wide a row of that text is. */
  guesses: { at: number; width: number }[];
};

// Padding a program may keep free on the right, scrollbar included.
const EDGE = 4;
const MAX_ROWS = 12;
// Characters a path or URL can be cut at; box drawing is not among them.
const JOINS = /[\w.~/@+\-:%?=&#,;$!*()[\]]/;

type Row = { text: string; at: Cell[]; wrapped: boolean; indent: number; end: number };

function readRow(term: Terminal, y: number): Row | null {
  const line = term.buffer.active.getLine(y - 1);
  if (!line) return null;
  let text = '';
  const at: Cell[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    // The second half of a wide character has no text of its own.
    if (!cell || cell.getWidth() === 0) continue;
    const ch = cell.getChars() || ' ';
    for (let i = 0; i < ch.length; i++) at.push({ x: x + 1, y });
    text += ch;
  }
  const trimmed = text.trimEnd();
  return {
    text, at, wrapped: line.isWrapped,
    indent: text.length - text.trimStart().length,
    end: trimmed ? at[trimmed.length - 1].x : 0,
  };
}

function continues(a: Row, b: Row, cols: number): boolean {
  if (b.wrapped) return true;
  return a.end >= cols - EDGE && b.end > 0
    && JOINS.test(a.text.trimEnd().slice(-1)) && JOINS.test(b.text[b.indent]);
}

/** The line that row `y` (1-based) is part of. `alone` never joins on a guess. */
export function logicalLine(term: Terminal, y: number, alone = false): Logical | null {
  const row = readRow(term, y);
  if (!row) return null;
  const joins = (a: Row, b: Row) => (alone ? b.wrapped : continues(a, b, term.cols));
  const rows = [row];
  for (let up = y - 1; up > 0 && rows.length < MAX_ROWS; up--) {
    const prev = readRow(term, up);
    if (!prev || !joins(prev, rows[0])) break;
    rows.unshift(prev);
  }
  for (let down = y + 1; rows.length < MAX_ROWS * 2; down++) {
    const next = readRow(term, down);
    if (!next || !joins(rows[rows.length - 1], next)) break;
    rows.push(next);
  }
  const out: Logical = { text: '', at: [], guesses: [] };
  rows.forEach((r, i) => {
    const guessed = i > 0 && !r.wrapped;
    const from = guessed ? r.indent : 0;
    const to = rows[i + 1]?.wrapped ? r.text.length : r.text.trimEnd().length;
    if (guessed) out.guesses.push({ at: out.text.length, width: rows[i - 1].end - r.indent });
    out.text += r.text.slice(from, to);
    out.at.push(...r.at.slice(from, to));
  });
  return out;
}

// The pattern of xterm's own web-links addon.
const URL_RE = /https?:\/\/[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/gi;

/**
 * The web addresses in a line. Nothing can confirm that a joined address is
 * right, but a program only cuts a word that is longer than a whole row: a
 * shorter one would have moved to the next row. So an address that ends at a
 * guessed join, and would have fitted a row with what follows, stops there.
 * A cut word also fills every row but its last, so a shorter row ends it.
 * `joins` are the offsets in `line.text` of the guesses left inside an address.
 */
export type UrlHit = { start: number; end: number; url: string; joins: number[] };
export function findUrls(line: Logical): UrlHit[] {
  const out: UrlHit[] = [];
  for (const m of line.text.matchAll(URL_RE)) {
    const start = m.index!;
    let url = m[0];
    const inside = line.guesses.filter((g) => g.at > start && g.at < start + url.length);
    const cut = inside.find((g, i) => url.length <= g.width || (i > 0 && g.width < inside[i - 1].width));
    if (cut) url = url.slice(0, cut.at - start).replace(/[:,.!?~[\]]+$/, '');
    const end = start + url.length;
    out.push({ start, end, url, joins: line.guesses.map((g) => g.at).filter((at) => at > start && at < end) });
  }
  return out;
}
