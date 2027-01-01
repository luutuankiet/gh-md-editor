// Git graph layout and line naming. Pure functions, no framework, no fetch.
//
// A LINE is a path of first parents: git puts the branch that received a merge
// first, so first parents follow one branch where columns do not.
//
// One rule carries the whole module: everything drawn for row N is decided from
// rows 0..N only. `--topo-order` lists every child before its parent, so by the
// time a commit arrives all claims on it are known. Loading another page can
// therefore add rows and fill in names, but never move, recolor or re-id a row
// that is already on screen.

export type GraphCommit = {
  sha: string;
  parents: string[];
  subject?: string;
  /** Decorations as /api/git/log returns them. Only `refs/stash` is read here. */
  refs?: string[];
};

/** A named ref. `sha` may be abbreviated, as /api/git/refs returns it. */
export type GraphTip = { name: string; sha: string; kind?: 'local' | 'remote' | 'tag' };

export type LayoutOptions = {
  /** The branch drawn as the main line. */
  base?: GraphTip | null;
  /** What HEAD points at. A detached HEAD has the name `HEAD`. */
  head?: GraphTip | null;
  /** Branch tips, for naming. Tags are ignored. */
  tips?: GraphTip[];
  /** True when no more rows can load, which makes every fact final. */
  complete?: boolean;
};

export const MAIN_LINE = 'main';
export const CURRENT_LINE = 'current';

/**
 * Color slots. Color belongs to the line, not to its column. 0 and 1 are kept
 * for main, the current line and the merge curves that lead into them; every
 * other line gets 2 or higher.
 */
export const MAIN_COLOR = 0;
export const CURRENT_COLOR = 1;
export const LINE_COLORS = [
  '#4aa3df', '#e58520',
  '#8bc34a', '#c586c0', '#e06c75', '#4db6ac', '#d4c95a', '#9a8cf0', '#b08968', '#e0529c',
];
const FREE_COLORS = LINE_COLORS.length - 2;

/**
 * A freed column is not given to a new line until this many rows later, so two
 * unrelated branches do not read as one. At 3, the ink of two lines in a column
 * is never within 2 rows; each row more only makes the graph wider.
 */
const COLUMN_REST_ROWS = 3;

/**
 * `link` is a merge edge whose commits belong to another line (`joins`), such
 * as the edge drawn when main is merged into a branch. It owns no commits.
 */
export type LineKind = 'main' | 'current' | 'branch' | 'link';

export type LineName = {
  text: string;
  /**
   * Where the name comes from. `merge` and `commit` are read from messages that
   * anyone can edit, so the UI must mark them. `base` and `head` are certain.
   */
  source: 'base' | 'head' | 'tip' | 'merge' | 'commit' | 'none';
  pr?: number;
  /** For an unnamed line: the merge that took it in, when there is one. */
  mergeSha?: string;
};

export type LineMerge = {
  /** The merge commit, and the line it sits on. */
  sha: string;
  into: string;
  row: number;
  /** The commit of this line that was merged. */
  at: string;
};

export type GraphLine = {
  id: string;
  kind: LineKind;
  color: number;
  name: LineName;
  /** Loaded commits on this line. */
  commits: number;
  firstSha: string;
  lastSha: string;
  firstRow: number;
  lastRow: number;
  /** The commit this line grew from, and the line that commit is on. */
  split: { sha: string; line: string } | null;
  /** Every loaded merge that took commits from this line. */
  merges: LineMerge[];
  /** The one for the card. `whole` is false when the line went on afterwards. */
  merge: (LineMerge & { whole: boolean }) | null;
  /** For a link: the line it leads to, once that row is loaded. */
  joins?: string;
  /** False means that loading more rows may still change the value. */
  final: { name: boolean; split: boolean; merge: boolean; commits: boolean };
};

/**
 * A stroke from the previous row's center to this row's center. `riders` are
 * lines that share the stroke on the way to the same commit.
 */
export type GraphSegment = { from: number; to: number; line: string; riders?: readonly string[] };
export type GraphRow = { sha: string; column: number; line: string; segments: GraphSegment[] };
export type GraphLayout = {
  rows: GraphRow[];
  lines: Map<string, GraphLine>;
  /** Strokes that leave the last loaded row, toward commits not loaded yet. */
  tail: GraphSegment[];
  /** Number of columns. */
  width: number;
};

// A stronger claim on a commit wins its line; the weaker lines end there.
const RANK_MERGE = 1;
const RANK_BRANCH = 2;
const RANK_CURRENT = 3;
const RANK_MAIN = 4;

type Lane = { want: string; line: string; rank: number; riders: readonly string[] };
type Strand = GraphSegment & { want: string };
type Intro = { sha: string; into: string; row: number; parent: number; at: string };

const sameSha = (full: string, asked: string | null | undefined) =>
  !!asked && (full === asked || (asked.length >= 4 && asked.length < full.length && full.startsWith(asked)));

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** The loaded part of a first-parent path, newest first. Stops before `until`. */
export function firstParentPath(commits: GraphCommit[], tip: string, until?: ReadonlySet<string>): string[] {
  const path: string[] = [];
  let next: string | undefined = tip;
  for (const c of commits) {
    if (!next) break;
    if (!sameSha(c.sha, next)) continue;
    if (until?.has(c.sha)) break;
    path.push(c.sha);
    next = c.parents[0];
  }
  return path;
}

/** Lay out commits given in `--topo-order`, newest first. */
export function layoutGraph(commits: GraphCommit[], options: LayoutOptions = {}): GraphLayout {
  const { base, head, complete = false } = options;
  const lanes: (Lane | null)[] = [];
  const rows: GraphRow[] = [];
  const lines = new Map<string, GraphLine>();
  const intros = new Map<string, Intro>();
  const subjects = new Map<string, string>();
  const stashes = new Set<string>();
  const ended = new Set<string>();
  // Per column: the row it was last used on, and the color of its last line.
  // Kept apart from `lanes`, which drops trailing empty columns.
  const lastUsed: number[] = [];
  const lastColor: number[] = [];
  // The first column waits for main, even before its tip is reached.
  const firstFree = base?.sha ? 1 : 0;
  let mainNext: string | null = base?.sha || null;
  let headNext: string | null = head?.sha || null;
  let strands: Strand[] = [];
  let width = 1;

  const freeColumn = (row: number) => {
    for (let col = firstFree; ; col++) {
      if (!lanes[col] && row - (lastUsed[col] ?? -Infinity) >= COLUMN_REST_ROWS) return col;
    }
  };

  // Avoid the colors in use beside the new line, starting from one that only
  // depends on its id, so a refresh tends to give a branch its old color. When
  // all are in use one must repeat, but never the last one in the same column.
  const pickColor = (id: string, column: number, beside?: number) => {
    const used = new Set<number | undefined>([beside, lastColor[column]]);
    for (const lane of lanes) if (lane) used.add(lines.get(lane.line)!.color);
    const start = hash(id) % FREE_COLORS;
    for (let i = 0; i < FREE_COLORS; i++) {
      const slot = 2 + ((start + i) % FREE_COLORS);
      if (!used.has(slot)) return slot;
    }
    return 2 + start === lastColor[column] ? 2 + ((start + 1) % FREE_COLORS) : 2 + start;
  };

  const openLine = (id: string, kind: LineKind, color: number): GraphLine => {
    const line: GraphLine = {
      id, kind, color,
      name: { text: '', source: 'none' },
      commits: 0, firstSha: '', lastSha: '', firstRow: -1, lastRow: -1,
      split: null, merges: [], merge: null,
      final: { name: false, split: false, merge: false, commits: false },
    };
    lines.set(id, line);
    return line;
  };

  const strongest = (sha: string): number => {
    let best = -1;
    for (let col = 0; col < lanes.length; col++) {
      if (lanes[col]?.want === sha && (best < 0 || lanes[col]!.rank > lanes[best]!.rank)) best = col;
    }
    return best;
  };

  commits.forEach((c, row) => {
    subjects.set(c.sha, c.subject ?? '');
    if (c.refs?.includes('refs/stash')) stashes.add(c.sha);

    // Which line is this commit on?
    const isMain = sameSha(c.sha, mainNext);
    const isCurrent = !isMain && sameSha(c.sha, headNext);
    const claim = strongest(c.sha);
    let id = claim < 0 ? `t:${c.sha}` : lanes[claim]!.line;
    if (isMain) id = MAIN_LINE;
    else if (isCurrent) id = CURRENT_LINE;

    // The current line may start on a commit that another branch grew from. It
    // then takes its own column instead of carrying on in that branch's.
    const claimedBy = claim < 0 ? null : lines.get(lanes[claim]!.line)!;
    const keepsColumn = claimedBy && (claimedBy.id === id || claimedBy.commits === 0);
    const column = isMain ? 0 : keepsColumn ? claim : freeColumn(row);

    let line = lines.get(id);
    if (!line) {
      if (isMain) line = openLine(id, 'main', MAIN_COLOR);
      else if (isCurrent) line = openLine(id, 'current', CURRENT_COLOR);
      else line = openLine(id, 'branch', pickColor(id, column));
    }

    // Strokes that arrive at this row bend to the dot if they lead here.
    const segments = strands.map(({ want, ...s }) => (want === c.sha ? { ...s, to: column } : s));

    // Every other line that leads here ends: it either split off from this
    // commit or, with no commits of its own, was only a link to it.
    const arriving = new Set<string>();
    for (let col = 0; col < lanes.length; col++) {
      const lane = lanes[col];
      if (lane?.want !== c.sha) continue;
      arriving.add(lane.line);
      for (const rider of lane.riders) arriving.add(rider);
      lanes[col] = null;
      lastUsed[col] = row;
    }
    lastUsed[column] = row;
    lastColor[column] = line.color;
    for (const other of arriving) {
      const arrived = lines.get(other)!;
      const intro = intros.get(other);
      if (intro && arrived.commits === 0) {
        line.merges.push({ sha: intro.sha, into: intro.into, row: intro.row, at: c.sha });
        if (other === id) arrived.kind = 'branch';
        else arrived.joins = id;
      } else if (other !== id) arrived.split = { sha: c.sha, line: id };
      if (other !== id) ended.add(other);
    }

    if (line.commits === 0) {
      line.firstSha = c.sha;
      line.firstRow = row;
    }
    line.commits++;
    line.lastSha = c.sha;
    line.lastRow = row;
    if (!c.parents.length) ended.add(id);

    if (isMain) {
      if (sameSha(c.sha, headNext)) headNext = null;
      mainNext = c.parents[0] ?? null;
    } else if (isCurrent) headNext = c.parents[0] ?? null;

    // Lanes that pass this row. Taken before the new edges join them.
    strands = [];
    lanes.forEach((lane, col) => {
      if (!lane) return;
      const through: Strand = { from: col, to: col, line: lane.line, want: lane.want };
      if (lane.riders.length) through.riders = lane.riders;
      strands.push(through);
    });

    c.parents.forEach((parent, index) => {
      let edgeLine = id;
      let rank = isMain ? RANK_MAIN : isCurrent ? RANK_CURRENT : RANK_BRANCH;
      const shared = strongest(parent);
      let col = shared >= 0 ? shared : index === 0 ? column : freeColumn(row);
      if (index > 0) {
        edgeLine = `m:${c.sha}:${index}`;
        rank = RANK_MERGE;
        // A merge curve has the color of the line it takes in, if that is known
        // by now: the next commit of main, HEAD's commit when main merges it
        // (so it cannot be on main), or a lane that already leads there.
        // Otherwise it gets a free color and keeps it, whatever loads later.
        let color: number;
        if (sameSha(parent, mainNext)) color = MAIN_COLOR;
        else if (isMain && sameSha(parent, headNext)) color = CURRENT_COLOR;
        else if (shared >= 0) color = lines.get(lanes[shared]!.line)!.color;
        else color = pickColor(edgeLine, col, line.color);
        openLine(edgeLine, 'link', color);
        intros.set(edgeLine, { sha: c.sha, into: id, row, parent: index, at: parent });
      }
      // Share a lane that already leads to this parent, unless this line has
      // the stronger claim: main must not run inside another branch's lane.
      if (shared >= 0 && lanes[shared]!.rank >= rank) {
        const lane = lanes[shared]!;
        lanes[shared] = { ...lane, riders: [...lane.riders, edgeLine] };
      } else {
        if (index === 0) col = column;
        while (lanes.length < col) lanes.push(null);
        lanes[col] = { want: parent, line: edgeLine, rank, riders: [] };
        lastColor[col] = lines.get(edgeLine)!.color;
      }
      strands.push({ from: column, to: col, line: edgeLine, want: parent });
    });

    while (lanes.length && !lanes[lanes.length - 1]) lanes.pop();
    width = Math.max(width, column + 1, lanes.length);
    rows.push({ sha: c.sha, column, line: id, segments });
  });

  finishLines();
  return { rows, lines, tail: strands.map(({ want: _want, ...s }) => s), width };

  function finishLines() {
    const tipNames = indexTips(options.tips ?? []);
    for (const line of lines.values()) {
      const over = complete || ended.has(line.id);
      const started = line.commits > 0;
      const whole = line.merges.filter((m) => m.at === line.firstSha);
      // The merge into main answers "how did it get there"; otherwise the
      // oldest merge of the whole line, otherwise the newest partial one.
      const pick =
        whole.find((m) => m.into === MAIN_LINE) ??
        whole.reduce<LineMerge | null>((a, m) => (!a || m.row > a.row ? m : a), null) ??
        line.merges.reduce<LineMerge | null>((a, m) => (!a || m.row < a.row ? m : a), null);
      line.merge = pick && { ...pick, whole: whole.length > 0 };
      line.name = nameLine(line, tipNames, over);
      line.final = {
        name: complete || (started && (line.name.source !== 'none' || over)),
        split: over,
        merge: over || whole.length > 0,
        commits: over,
      };
    }
    for (const line of lines.values()) {
      const target = line.joins && lines.get(line.joins);
      if (!target) continue;
      line.name = target.name;
      line.final.name = target.final.name;
    }
  }

  function nameLine(line: GraphLine, tipNames: (sha: string) => string | undefined, over: boolean): LineName {
    if (line.kind === 'main') return { text: base?.name || 'main', source: 'base' };
    if (line.kind === 'current') return { text: head?.name || 'HEAD', source: 'head' };
    const intro = intros.get(line.id);
    const first = line.firstSha || intro?.at || '';
    const tip = tipNames(first) ?? (stashes.has(first) ? 'stash' : undefined);
    if (tip) return { text: tip, source: 'tip' };
    if (intro) {
      const merge = commits[intro.row];
      const named = parseMergeSubject(merge.subject ?? '', merge.parents.length, intro.parent);
      if (named) return { text: named.branch ?? `PR #${named.pr}`, source: 'merge', ...(named.pr ? { pr: named.pr } : {}) };
    }
    // Only a line of exactly one commit: on a longer one, the number names the
    // PR of its last commit and not the line.
    const pr = over && line.commits === 1 ? parseSquashPr(subjects.get(first) ?? '') : null;
    if (pr) return { text: `PR #${pr}`, source: 'commit', pr };
    return { text: '', source: 'none', ...(intro ? { mergeSha: intro.sha } : {}) };
  }
}

function indexTips(tips: GraphTip[]): (sha: string) => string | undefined {
  const byLength = new Map<number, Map<string, GraphTip>>();
  for (const tip of tips) {
    if (!tip.sha || tip.kind === 'tag') continue;
    const same = byLength.get(tip.sha.length) ?? new Map<string, GraphTip>();
    byLength.set(tip.sha.length, same);
    const held = same.get(tip.sha);
    // A local branch names the line better than its copy on a remote.
    if (!held || (held.kind === 'remote' && tip.kind !== 'remote')) same.set(tip.sha, tip);
  }
  return (sha) => {
    let found: GraphTip | undefined;
    for (const [length, same] of byLength) {
      const tip = same.get(sha.slice(0, length));
      if (tip && (!found || (found.kind === 'remote' && tip.kind !== 'remote'))) found = tip;
    }
    return found?.name;
  };
}

/**
 * The branch or PR that parent number `parent` (1 = second parent) came from,
 * as the merge subject tells it. Null rather than a guess.
 */
export function parseMergeSubject(
  subject: string,
  parentCount: number,
  parent = 1,
): { branch?: string; pr?: number } | null {
  let m: RegExpMatchArray | null;
  if (parentCount === 2) {
    // GitHub writes owner/branch here, and a branch may itself hold slashes.
    if ((m = subject.match(/^Merge pull request #(\d+) from [^/\s]+\/(\S+)$/))) return { branch: m[2], pr: +m[1] };
    if ((m = subject.match(/^Merge (?:PR|pull request) #(\d+) from (\S+)$/i))) return { branch: m[2], pr: +m[1] };
    if ((m = subject.match(/^Merged in (\S+) \(pull request #(\d+)\)$/))) return { branch: m[1], pr: +m[2] };
    if ((m = subject.match(/^Merge(?:d)? (?:PR|pull request) #?(\d+)\b/i))) return { pr: +m[1] };
    if ((m = subject.match(/^Merge (?:remote-tracking )?branch '([^']+)'(?: of \S+)?(?: into .+)?$/))) return { branch: m[1] };
    return null;
  }
  // An octopus merge lists its branches in parent order. Git leaves out heads
  // that were already merged, so names only count when none is missing.
  m = subject.match(/^Merge (?:remote-tracking )?branches ((?:'[^']+'(?:, | and )?)+)(?: of \S+)?(?: ?into .+)?$/);
  const names = m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
  return names.length === parentCount - 1 ? { branch: names[parent - 1] } : null;
}

/** The number a squash merge leaves at the end of its subject: `title (#12)`. */
export function parseSquashPr(subject: string): number | null {
  const m = subject.match(/\(#(\d+)\)\s*$/);
  return m ? +m[1] : null;
}

/** A name ready to show, with its source when that is only a message. */
export function lineLabel(name: LineName): string {
  if (name.source === 'none') return name.mergeSha ? `Unnamed line, merged in ${name.mergeSha.slice(0, 7)}` : 'Unnamed line';
  const pr = name.pr && name.text !== `PR #${name.pr}` ? `, PR #${name.pr}` : '';
  const from = name.source === 'merge' ? ' (from merge message)' : name.source === 'commit' ? ' (from commit message)' : '';
  return `${name.text}${pr}${from}`;
}

/** Does this stroke belong to the path of a line, alone or shared? */
export function segmentOnLine(segment: GraphSegment, line: string): boolean {
  return segment.line === line || !!segment.riders?.includes(line);
}

/** Ids of the lines that cross or touch a row, left to right. */
export function linesAtRow(layout: GraphLayout, row: number): string[] {
  const at = layout.rows[row];
  if (!at) return [];
  const columns = new Map<string, number>([[at.line, at.column]]);
  for (const s of at.segments) if (!columns.has(s.line)) columns.set(s.line, s.to);
  return [...columns].sort((a, b) => a[1] - b[1]).map(([line]) => line);
}
