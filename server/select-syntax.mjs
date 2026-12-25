// The selection expression: `+release,git --exclude tag:hard`. A space means either,
// a comma means both, `+x` adds what to do before x, `x+` what comes after it, `@x` both ways.
// Shared by the page and the command line, so: no imports, no browser or node APIs.
// `index` comes from selectIndex() in src/lib/select-index.ts.

const TYPES = ['domain', 'area', 'skill', 'topic', 'exercise', 'roadmap', 'milestone', 'principle'];
const STATES = {
  new: 'new', 'not-started': 'new', progress: 'progress', 'in-progress': 'progress', done: 'done',
  passed: 'passed', marked: 'marked', archived: 'archived', skipped: 'skipped',
};
const FINISHED = ['done', 'passed', 'marked', 'archived', 'skipped'];
const DIFFICULTIES = ['intro', 'core', 'stretch'];
const METHODS = ['type', 'state', 'difficulty', 'tag', 'roadmap', 'principle', 'set', 'host', 'session', 'ex'];
const SAME_METHOD = { resource_type: 'type' };

/** `at`: where in the text; `fix`: what to type instead. */
export class SelectError extends Error {
  constructor(message, at, fix = '') { super(message); this.name = 'SelectError'; this.at = at; this.fix = fix; }
}

// ---------- names

// Case is ignored; space, - and _ are one character.
const plain = (s) => s.toLowerCase().replace(/[-_\s]+/g, '-');
const isPattern = (s) => /[*?]|\[[^\]]+\]/.test(s);

// `[a-c1]` as a test of one character.
function charSet(inside, at) {
  const chars = [...inside], ranges = [];
  for (let i = 0; i < chars.length; i++) {
    const isRange = chars[i + 1] === '-' && i + 2 < chars.length;
    const [from, to] = [chars[i], isRange ? chars[i + 2] : chars[i]];
    if (from > to) throw new SelectError(`The range ${from}-${to} is backwards`, at, `[${to}-${from}]`);
    ranges.push([from, to]);
    if (isRange) i += 2;
  }
  return (c) => ranges.some(([from, to]) => c >= from && c <= to);
}

// The pieces between the stars, each a list of tests of one character.
function piecesOf(pattern, at) {
  const pieces = [[]];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i], end = c === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (c === '*') pieces.push([]);
    else if (c === '?') pieces.at(-1).push(() => true);
    else if (end > 0) { pieces.at(-1).push(charSet(pattern.slice(i + 1, end), at)); i = end; }
    else pieces.at(-1).push((other) => other === c);
  }
  return pieces;
}

// Each piece is looked for once, after the one before it. A RegExp with many
// stars can take seconds on one long name.
function matcher(value, at) {
  const want = plain(value);
  if (!isPattern(want)) return (name) => name === want;
  const pieces = piecesOf(want, at);
  const fits = (piece, name, from) => from >= 0 && from + piece.length <= name.length && piece.every((test, i) => test(name[from + i]));
  if (pieces.length === 1) return (name) => name.length === pieces[0].length && fits(pieces[0], name, 0);
  const first = pieces[0], last = pieces.at(-1), middle = pieces.slice(1, -1);
  return (name) => {
    const end = name.length - last.length;
    if (end < first.length || !fits(first, name, 0) || !fits(last, name, end)) return false;
    let from = first.length;
    for (const piece of middle) {
      while (from + piece.length <= end && !fits(piece, name, from)) from++;
      if (from + piece.length > end) return false;
      from += piece.length;
    }
    return true;
  };
}

// ---------- parser

// Splits on `stop` characters that are outside quotes.
function split(text, stop, offset = 0) {
  const parts = [];
  let start = 0, quoteAt = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') quoteAt = quoteAt < 0 ? i : -1;
    else if (quoteAt < 0 && stop.test(text[i])) { parts.push({ text: text.slice(start, i), at: offset + start }); start = i + 1; }
  }
  if (quoteAt >= 0) throw new SelectError('Close the quote', offset + quoteAt, 'add a " after the name');
  parts.push({ text: text.slice(start), at: offset + start });
  return parts;
}

const TERM = /^(?:(@)|(\d*)(\+))?(?:([a-z_]+):)?("[^"]*"|[^"+@]*)(?:(\+)(\d*))?$/i;
const stepsOf = (sign, n) => (!sign ? 0 : n ? Number(n) : Infinity);

function parseTerm({ text, at }) {
  if (!text) throw new SelectError('A comma needs a name on both sides, with no spaces', at, 'git,sql');
  const m = TERM.exec(text);
  if (!m) throw new SelectError('Put quotes around a name that contains + or @', at, '"c++"');
  const [, atSign, beforeN, before, rawMethod, rawValue, after, afterN] = m;
  const value = rawValue.replaceAll('"', '').trim();
  const typed = rawMethod?.toLowerCase() ?? null;
  const method = SAME_METHOD[typed] ?? typed;
  if (method && !METHODS.includes(method)) throw new SelectError(`Unknown filter ${typed}:`, at, `use one of ${METHODS.join(', ')}, or put quotes around a name that contains :`);
  if (!value) throw new SelectError(method ? `Type a value after ${typed}:` : 'Type a name next to + or @', at, method ? `${typed}:name` : '+name');
  if (atSign && after) throw new SelectError('Use @ or a + after the name, not both', at, `@${rawValue}`);
  if (method === 'type' && !TYPES.includes(value.toLowerCase())) throw new SelectError(`Unknown type ${value}`, at, `use one of ${TYPES.join(', ')}`);
  if (method === 'state' && !Object.hasOwn(STATES, value.toLowerCase())) throw new SelectError(`Unknown state ${value}`, at, `use one of ${[...new Set(Object.values(STATES))].join(', ')}`);
  if (method === 'difficulty' && !DIFFICULTIES.includes(value.toLowerCase())) throw new SelectError(`Unknown difficulty ${value}`, at, `use one of ${DIFFICULTIES.join(', ')}`);
  return {
    method, value, at: !!atSign, before: stepsOf(before, beforeN), after: stepsOf(after, afterN), pos: at,
    like: matcher(method === 'ex' ? `ex:${value}` : value, at), pattern: isPattern(value),
  };
}

/** Throws a SelectError. A side is a list of groups; a group is the terms joined by commas. */
export function parse(text) {
  const sides = { include: [], exclude: [] };
  let side = 'include';
  for (const word of split(text, /\s/)) {
    if (!word.text) continue;
    if (word.text === '--exclude') {
      if (side === 'exclude') throw new SelectError('Use --exclude once', word.at, 'list everything to leave out after one --exclude');
      side = 'exclude';
    } else sides[side].push(split(word.text, /,/, word.at).map(parseTerm));
  }
  if (side === 'exclude' && !sides.exclude.length) throw new SelectError('Type what to leave out after --exclude', text.length, 'git --exclude merge');
  if (!sides.include.length) throw new SelectError(side === 'exclude' ? 'Type what to select before --exclude' : 'Type what to select', 0, 'git --exclude merge');
  return sides;
}

// ---------- evaluator

const namesKept = new WeakMap();  // index -> node id -> its names, as compared
function namesOf(g, n) {
  let kept = namesKept.get(g);
  if (!kept) namesKept.set(g, kept = new Map());
  let names = kept.get(n.id);
  if (!names) kept.set(n.id, names = [n.id, n.id.split(/[./:]/).pop(), n.title].map(plain));
  return names;
}

function withInside(g, ids) {
  const seen = new Set(ids);
  for (const id of seen) for (const kid of g.kids.get(id) ?? []) seen.add(kid);
  return seen;
}

// One step crosses one "do this first" link. An item also has the links of what it is inside.
// `run.reached` collects the items the links lead to.
function follow(g, start, links, steps, run) {
  const found = new Set(start), checked = new Set();
  let edge = found.size ? new Set(start) : start;
  for (let step = 0; step < steps && edge.size; step++) {
    const next = new Set();
    for (const id of edge) for (const up of g.upward(id)) {
      if (checked.has(up)) continue;
      checked.add(up);
      for (const to of links.get(up) ?? []) if (run.guesses || !to.guess) next.add(to.id);
    }
    if (links === g.needs) for (const id of next) if (!start.has(id)) run.reached.add(id);
    edge = new Set([...withInside(g, next)].filter((id) => !found.has(id)));
    for (const id of edge) found.add(id);
  }
  return found;
}

const isFinished = (n) => n.state === 'done' || n.archived || n.skipped;

function hasState(n, state) {
  if (n.kind !== 'exercise') return false;
  if (state === 'skipped') return n.skipped;
  if (state === 'archived') return n.archived;
  if (n.archived) return false;
  if (state === 'passed') return n.state === 'done' && n.byHand === false;
  if (state === 'marked') return n.state === 'done' && n.byHand === true;
  return n.state === (state === 'progress' ? 'attempted' : state);
}

function directMatches(g, { method, value, like }) {
  const asTyped = value.toLowerCase();
  const named = (n) => namesOf(g, n).some(like);
  const sessions = method === 'session' ? g.sessions.filter((s) => like(plain(s.id)) || like(plain(s.title))) : [];
  const test = {
    type: (n) => n.kind === asTyped,
    state: (n) => hasState(n, STATES[asTyped]),
    difficulty: (n) => n.difficulty === asTyped,
    tag: (n) => n.tags.some((t) => like(plain(t))),
    roadmap: (n) => n.kind === 'roadmap' && named(n),
    principle: (n) => n.kind === 'principle' && named(n),
    set: (n) => n.sets.some((s) => like(plain(s))),
    host: (n) => n.hosts.some((h) => like(plain(h))),
    session: (n) => sessions.some((s) => s.items.has(n.id)),
  }[method] ?? named;
  return g.nodes.filter(test).map((n) => n.id);
}

// `asked`: finished exercises the learner named or asked for by state. They are not left out.
function evalTerm(g, term, run) {
  const direct = directMatches(g, term);
  const exactName = (!term.method || term.method === 'ex') && !term.pattern;
  const byState = term.method === 'state' && FINISHED.includes(term.value.toLowerCase());
  const asked = new Set(exactName || byState ? direct.filter((id) => g.byId.get(id).kind === 'exercise') : []);
  const start = withInside(g, direct);
  let ids;
  if (term.at) ids = follow(g, follow(g, start, g.neededBy, Infinity, run), g.needs, Infinity, run);
  else {
    ids = follow(g, start, g.needs, term.before, run);
    for (const id of follow(g, start, g.neededBy, term.after, run)) ids.add(id);
  }
  run.terms.push({ term, direct, start });
  return { ids, asked };
}

function evalSide(g, groups, run) {
  const ids = new Set(), asked = new Set();
  for (const group of groups) {
    const terms = group.map((term) => evalTerm(g, term, run));
    for (const id of terms[0].ids) if (terms.every((t) => t.ids.has(id))) {
      ids.add(id);
      if (terms.some((t) => t.asked.has(id))) asked.add(id);
    }
  }
  return { ids, asked };
}

function evaluate(g, { include, exclude }, guesses) {
  const run = { guesses, reached: new Set(), terms: [] };
  const { ids, asked } = evalSide(g, include, run);
  const without = { guesses, reached: new Set(), terms: [] };
  for (const id of evalSide(g, exclude, without).ids) ids.delete(id);
  return { ids, asked, run, without };
}

// ---------- notes

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
const item = (g, id) => ({ id, title: g.byId.get(id).title, path: g.upward(id).slice(1).reverse().map((up) => g.byId.get(up).title).join(' > ') });
const nameIn = (g, { term, direct }) => (direct.length === 1 ? g.byId.get(direct[0]).title : term.method ? `${term.method}:${term.value}` : term.value);

function notesOf(g, parsed, all, picked) {
  const { ids, run, without } = all;
  const notes = [];
  const add = (kind, text, items = []) => notes.push({ kind, text, items });

  for (const t of [...run.terms, ...without.terms]) {
    const { term, direct } = t;
    if (!direct.length) { add('no-match', `Nothing matches ${term.method ? `${term.method}:` : ''}${term.value}.`); continue; }
    if (!term.method && !term.pattern && direct.length > 1) add('same-name', `${direct.length} items are called ${term.value}`, direct.map((id) => item(g, id)));
  }
  for (const t of run.terms) {
    if (!t.direct.length) continue;
    const hasLinks = (links) => [...t.start].some((id) => g.upward(id).some((up) => links.has(up)));
    if ((t.term.before || t.term.at) && !hasLinks(g.needs)) add('nothing-before', `Nothing is listed to do before ${nameIn(g, t)}.`);
    if ((t.term.after || t.term.at) && !hasLinks(g.neededBy)) add('nothing-after', `Nothing is listed to do after ${nameIn(g, t)}.`);
  }

  const isEmpty = (id) => ![...withInside(g, [id])].some((x) => g.byId.get(x).kind === 'exercise');
  const empty = [...run.reached].filter((id) => ids.has(id) && isEmpty(id)).map((id) => item(g, id));
  if (empty.length) {
    const kinds = new Set(empty.map((i) => g.byId.get(i.id).kind));
    const [verb, have] = empty.length === 1 ? ['comes', 'has'] : ['come', 'have'];
    add('no-exercises', `${count(empty.length, kinds.size === 1 ? [...kinds][0] : 'item')} ${verb} first but ${have} no exercises yet: ${empty.map((i) => i.title).join(', ')}`, empty);
  }

  if (g.hasGuesses) {
    const sure = evaluate(g, parsed, false).ids;
    const guessed = picked.filter((n) => !sure.has(n.id)).map((n) => item(g, n.id));
    if (guessed.length) add('guessed', `${count(guessed.length, 'exercise')} ${guessed.length === 1 ? 'comes' : 'come'} only through a guessed link`, guessed);
  }
  return notes;
}

// One roadmap alone keeps its step order. Everything else follows the list.
function orderOf(g, { include, exclude }, { run }) {
  const only = include.length === 1 && include[0].length === 1 && !exclude.length ? run.terms[0] : null;
  if (!only || only.term.at || only.term.before || only.term.after || only.direct.length !== 1) return null;
  return g.routeOrder.get(only.direct[0]) ?? null;
}

/** Throws a SelectError. `picked` and `left` are exercises; `left` are finished ones nobody asked for by name or state. */
export function select(index, text) {
  const parsed = parse(text);
  const all = evaluate(index, parsed, true);
  const order = orderOf(index, parsed, all);
  const nodes = order ? order.map((id) => index.byId.get(id)) : index.nodes;
  const exercises = nodes.filter((n) => n.kind === 'exercise' && all.ids.has(n.id));
  const isLeft = (n) => isFinished(n) && !all.asked.has(n.id);
  const picked = exercises.filter((n) => !isLeft(n));
  return { ids: all.ids, picked: picked.map((n) => n.id), left: exercises.filter(isLeft).map((n) => n.id), notes: notesOf(index, parsed, all, picked) };
}

/** How many exercises `select` would pick, without its notes. Throws a SelectError. */
export function countPicked(index, text) {
  const { ids, asked } = evaluate(index, parse(text), true);
  let picked = 0;
  for (const id of ids) {
    const n = index.byId.get(id);
    if (n.kind === 'exercise' && (!isFinished(n) || asked.has(id))) picked++;
  }
  return picked;
}

// ---------- the expression in words

const STATE_WORDS = {
  new: 'not started', progress: 'in progress', done: 'done', passed: 'passed', marked: 'marked done', archived: 'archived', skipped: 'skipped',
};

function termInWords(g, term) {
  const { method, value, before, after } = term;
  const direct = !method || ['roadmap', 'principle', 'ex'].includes(method) ? directMatches(g, term) : [];
  const name = direct.length === 1 ? g.byId.get(direct[0]).title : value;
  const what = {
    type: `every ${value.toLowerCase()}`, difficulty: `${value.toLowerCase()} exercises`, state: `exercises ${STATE_WORDS[STATES[value.toLowerCase()]]}`, tag: `items tagged ${value}`,
    roadmap: `roadmap ${name}`, principle: `principle ${name}`, set: `set ${value}`, host: `exercises on ${value}`, session: `session ${value}`,
  }[method] ?? name;
  if (term.at) return `${what} with everything after it, and everything to do before those`;
  const far = (n) => (n === Infinity ? 'everything' : count(n, 'step'));
  const more = [before && `${far(before)} to do before it`, after && `${far(after)} after it`].filter(Boolean);
  return more.length ? `${what} with ${more.join(' and ')}` : what;
}

/** What `parse` understood, as one line. */
export function readback({ include, exclude }, index) {
  const side = (groups) => groups.map((group) => group.map((t) => termInWords(index, t)).join(', only what is also in ')).join('; or ');
  return `${side(include)}${exclude.length ? `; leaving out ${side(exclude)}` : ''}`;
}

// For the suggestions (src/lib/select-suggest.ts), so they read names and states as the parser does.
export { TYPES, STATES, DIFFICULTIES, METHODS, SAME_METHOD, FINISHED, plain, isPattern, withInside, isFinished, hasState, directMatches };
