// Which file lines a selection in the search editor covers, and how they read
// in a copied payload. Pure, so it can be checked without a browser.

// What one row of the search editor shows. head: a file header. cont: a row
// typed under a result line; it holds that line's own entry. Rows that belong
// to no file (the query header, the count, gaps) are null.
export interface ShownRow { path: string; line: number; head?: boolean; cont?: ShownRow }

// Per file, in the order shown: the row numbers of its selected lines.
export interface FilePick { path: string; rows: number[] }

// rows is indexed by 1-based row number; spans are inclusive row ranges, in
// any order, overlapping or not. A collapsed file counts in full as soon as
// one of its rows is touched, since its header is all there is to select. An
// open file's header adds nothing beside selected lines; with only headers
// selected, it stands for all of that file's lines. A row typed under a line
// has no number in the file yet, so it always goes with that line.
export function pickLines(
  rows: readonly (ShownRow | null | undefined)[],
  spans: readonly (readonly [number, number])[],
  collapsed: (headRow: number) => boolean,
): FilePick[] {
  const chosen = new Set<number>();
  const heads = new Set<number>();
  const takeFile = (head: number) => {
    for (let n = head + 1; n < rows.length && !rows[n]?.head; n++) if (rows[n] && !rows[n]!.cont) chosen.add(n);
  };
  for (const [first, last] of spans) {
    // The header above the first row, which may be hidden under its fold.
    let above = Math.min(first, rows.length - 1);
    while (above > 0 && !rows[above]?.head) above--;
    if (above > 0 && above < first && collapsed(above)) takeFile(above);
    for (let n = first; n <= last && n < rows.length; n++) {
      const r = rows[n];
      if (!r) continue;
      if (r.head) { heads.add(n); if (collapsed(n)) takeFile(n); continue; }
      let at = n;
      while (rows[at]?.cont) at--;
      chosen.add(at);
    }
  }
  if (!chosen.size) heads.forEach(takeFile);

  const byPath = new Map<string, Map<number, number>>();
  for (const n of [...chosen].sort((a, b) => a - b)) {
    const { path, line } = rows[n]!;
    const lines = byPath.get(path) ?? new Map<number, number>();
    if (!lines.has(line)) lines.set(line, n);
    byPath.set(path, lines);
  }
  return [...byPath].map(([path, lines]) => ({ path, rows: [...lines.values()] }));
}

// "2-8,36-49" and the body for lines in ascending order. Between two runs sits
// a sentence in \u22EF characters, which no programming language starts a line with.
export function linesBody(lines: readonly { line: number; text: string }[]): { lines: string; body: string } {
  const runs: [number, number][] = [];
  const out: string[] = [];
  for (const { line, text } of lines) {
    const run = runs[runs.length - 1];
    if (run && line === run[1] + 1) run[1] = line;
    else {
      if (run) {
        const [a, b] = [run[1] + 1, line - 1];
        out.push(`\u22EF ${a === b ? `line ${a}` : `lines ${a}-${b}`} not copied, continues at line ${line} \u22EF`);
      }
      runs.push([line, line]);
    }
    out.push(text);
  }
  return { lines: runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(','), body: out.join('\n') };
}
