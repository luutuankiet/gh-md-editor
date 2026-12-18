// File paths in terminal output, the way VS Code's terminal finds them: an
// absolute, ~ or relative path, optionally followed by a position in one of
// the shapes compilers print. Only the text is parsed here; whether the file
// exists is the server's call, and nothing is underlined until it says so.

export type PathHit = {
  // String offsets into the line, end exclusive.
  start: number;
  end: number;
  path: string;
  line?: number;
  col?: number;
};

// One path character: no spaces, quotes, brackets or the separators compilers
// put after a path (":" "(" ","). Paths with spaces are not matched.
const C = String.raw`[\w.@+\-]`;
const PATH = [
  // /abs/path, ~/x, ./a/b, ../a, and a bare ~ followed by a slash.
  String.raw`(?:~|\.{1,2})?(?:\/${C}+)+`,
  // models/foo.sql: relative with at least one slash.
  String.raw`${C}+(?:\/${C}+)+`,
  // foo.py: a bare name needs an extension that starts with a letter, so
  // version numbers like 1.2.3 stay plain text.
  String.raw`[\w@+\-]${C}*\.[A-Za-z]\w*`,
].join('|');
// :12, :12:5 (gcc, eslint, dbt), :12-18 (a range, opened at its first line); (12,5) (tsc); ", line 12" (python);
// #L12, #L12-L18 (GitHub).
const POS = String.raw`:(\d+)(?:-\d+|:(\d+))?|\((\d+)(?:,\s*(\d+))?\)|", line (\d+)|#L(\d+)(?:-L?\d+)?`;
const RE = new RegExp(String.raw`(?<![\w.~\/@+\-])(${PATH})(?:${POS})?`, 'g');
const URL_RE = /\b[a-z][\w+.-]*:\/\/\S+/gi;

export function findPaths(text: string): PathHit[] {
  // URLs are found by findUrls in term-rows.ts; a path inside one is not a file link.
  const urls: [number, number][] = [];
  for (const m of text.matchAll(URL_RE)) urls.push([m.index!, m.index! + m[0].length]);
  const out: PathHit[] = [];
  for (const m of text.matchAll(RE)) {
    const start = m.index!;
    let p = m[1];
    // A sentence-ending dot or a trailing slash is punctuation, not the path.
    const posText = m[0].slice(m[1].length);
    if (!posText) p = p.replace(/[.\-]+$/, '');
    if (!p || p === '.' || p === '..' || /^\.+\/?$/.test(p)) continue;
    const end = start + (posText ? m[0].length : p.length);
    if (urls.some(([a, b]) => start < b && end > a)) continue;
    const line = Number(m[2] ?? m[4] ?? m[6] ?? m[7]) || undefined;
    const col = Number(m[3] ?? m[5]) || undefined;
    // The python shape starts with the quote after the path: the link covers
    // the path alone, which is what a click target should look like there.
    const linkEnd = m[6] ? start + p.length : end;
    out.push({ start, end: linkEnd, path: p, line, col });
  }
  return out;
}
