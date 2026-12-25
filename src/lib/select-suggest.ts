// What to suggest while a selection rule is typed: `suggest(index, text, caret)`, then `accept(text, one)`.
// The rule itself is read by server/select-syntax.mjs. No Svelte and no DOM here.
import {
  DIFFICULTIES, FINISHED, METHODS, SAME_METHOD, STATES, TYPES, countPicked, hasState, isFinished, isPattern, parse, plain, select, withInside,
  type SelectIndex, type SelectNode, type Selection,
} from '../../server/select-syntax.mjs';
import { similarSpelling } from '../../server/learner-search-rank.mjs';
import { STATE_WORDS } from './learn-words';

export type Suggestion = {
  kind: 'example' | 'filter' | 'value' | 'name' | 'next';
  label: string;
  note: string;          // the kind of a name, or what a filter, value or sign means
  path: string;          // of a name: what it is inside, outermost first
  count: number | null;  // exercises it would pick on its own
  from: number; to: number; insert: string;  // the part of the text it replaces, and with what
  caret: number;         // where the caret goes
  open: boolean;         // the rule needs more typing after it: `tag:`, a comma, `--exclude`
};

const LIMIT = 12;
const EXAMPLES = 5;

/** The text and the caret after picking a suggestion. */
export function accept(text: string, s: Suggestion): { text: string; caret: number } {
  return { text: text.slice(0, s.from) + s.insert + text.slice(s.to), caret: s.caret };
}

// ---------- what can be named

type Entry = {
  label: string; note: string; node?: SelectNode;
  keys: string[];        // what the parser compares a typed value with
  find: string[];        // what typed text is looked for in, the best one first
  texts: string[];       // what to insert, the nicest first; the last one is an id
  ids: string[];         // the items it matches
  asked: boolean;        // naming it also picks finished exercises
  word?: Word;
};
type Word = { text: string; count: number };
type Book = { entries: Entry[]; byKey: Map<string, Entry[]>; key: (typed: string) => string; byCount: boolean };

const FILTER_NOTES: Record<string, string> = {
  type: 'topic, skill, exercise and other kinds', state: 'not started, in progress, done', difficulty: 'intro, core or stretch', tag: 'a tag', roadmap: 'a roadmap',
  principle: 'a principle', set: 'an exercise set', host: 'the computer it is on', session: 'a focus session', ex: 'one exercise, by its id',
};
const KIND_ORDER = ['domain', 'area', 'skill', 'topic', 'roadmap', 'milestone', 'principle', 'exercise'];
const stateWord = (state: string) => (state === 'skipped' ? 'Skipped' : STATE_WORDS[state as keyof typeof STATE_WORDS].word);
const kindRank = (e: Entry) => KIND_ORDER.indexOf(e.note);
const lastPart = (id: string) => id.split(/[./:]/).pop() ?? id;

function bookOf(entries: Entry[], { key = plain, byCount = false } = {}): Book {
  const byKey = new Map<string, Entry[]>();
  for (const entry of entries) for (const k of new Set(entry.keys)) {
    const same = byKey.get(k);
    if (same) same.push(entry); else byKey.set(k, [entry]);
  }
  return { entries, byKey, key, byCount };
}

const entryOfNode = (n: SelectNode, texts = [n.title, n.id]): Entry => ({
  label: n.title, note: n.kind, node: n, texts, ids: [n.id], asked: false,
  keys: [n.id, lastPart(n.id), n.title].map(plain), find: [n.title, n.id].map(plain),
});

// Values an item carries itself, as tags and hosts. Spellings the parser takes as one are one entry.
function carried(index: SelectIndex, valuesOf: (n: SelectNode) => readonly string[]): Entry[] {
  const found = new Map<string, Entry>();
  for (const n of index.nodes) for (const value of new Set(valuesOf(n))) {
    const key = plain(value), entry = found.get(key);
    if (!entry) found.set(key, { label: value, note: '', keys: [key], find: [key], texts: [value], ids: [n.id], asked: false });
    else if (entry.ids.at(-1) !== n.id) entry.ids.push(n.id);
  }
  return [...found.values()];
}

// A set goes by its folder and by its title: one entry for both.
function setsOf(index: SelectIndex): Entry[] {
  const found = new Map<string, Entry>();
  for (const n of index.nodes) {
    if (!n.sets.length) continue;
    const id = n.sets.join('\n'), entry = found.get(id), names = [...n.sets].reverse();
    if (entry) entry.ids.push(n.id);
    else found.set(id, { label: names[0], note: names.length > 1 ? n.sets[0] : '', keys: names.map(plain), find: names.map(plain), texts: names, ids: [n.id], asked: false });
  }
  return [...found.values()];
}

function fixedValues(index: SelectIndex, values: readonly string[], test: (n: SelectNode, value: string) => boolean, more: (value: string) => Partial<Entry>): Entry[] {
  return values.map((value): Entry => ({
    label: value, note: '', keys: [value], find: [value], texts: [value], asked: false, ids: index.nodes.filter((n) => test(n, value)).map((n) => n.id), ...more(value),
  })).filter((e) => e.ids.length);
}

const lower = (s: string) => s.toLowerCase();
const BOOKS: Record<string, (index: SelectIndex) => Book> = {
  name: (index) => bookOf(index.nodes.map((n) => ({ ...entryOfNode(n), asked: n.kind === 'exercise' }))),
  type: (index) => bookOf(fixedValues(index, TYPES, (n, type) => n.kind === type, () => ({})), { key: lower }),
  state: (index) => bookOf(fixedValues(index, [...new Set(Object.values(STATES))], hasState, (state) => {
    const typed = Object.keys(STATES).filter((s) => STATES[s] === state);
    return { note: stateWord(state), keys: typed, find: [...typed, plain(stateWord(state))], asked: FINISHED.includes(state) };
  }), { key: lower }),
  difficulty: (index) => bookOf(fixedValues(index, DIFFICULTIES, (n, level) => n.difficulty === level, () => ({})), { key: lower }),
  tag: (index) => bookOf(carried(index, (n) => n.tags), { byCount: true }),
  host: (index) => bookOf(carried(index, (n) => n.hosts), { byCount: true }),
  set: (index) => bookOf(setsOf(index), { byCount: true }),
  roadmap: (index) => bookOf(ofKind(index, 'roadmap')),
  principle: (index) => bookOf(ofKind(index, 'principle')),
  session: (index) => bookOf(index.sessions.map((s): Entry => ({
    label: s.title, note: '', keys: [s.id, s.title].map(plain), find: [s.title, s.id].map(plain), texts: [s.title, s.id],
    ids: index.nodes.filter((n) => s.items.has(n.id)).map((n) => n.id), asked: false,
  }))),
  ex: (index) => bookOf(
    index.nodes.filter((n) => n.id.startsWith('ex:')).map((n) => ({ ...entryOfNode(n, [n.id.slice(3)]), keys: [plain(n.id)], asked: true })),
    { key: (typed) => plain(`ex:${typed}`) },
  ),
};
const ofKind = (index: SelectIndex, kind: string) =>
  index.nodes.filter((n) => n.kind === kind).map((n) => entryOfNode(n, [n.title, lastPart(n.id), n.id]));

// Each book is made the first time it is needed, once per index.
const booksKept = new WeakMap<SelectIndex, Map<string, Book>>();
function book(index: SelectIndex, name: string): Book {
  let kept = booksKept.get(index);
  if (!kept) booksKept.set(index, kept = new Map());
  let made = kept.get(name);
  if (!made) kept.set(name, made = BOOKS[name](index));
  return made;
}

// ---------- the text of a name or value

const needsQuotes = (s: string) => /[\s,+@:]/.test(s) || /^\d+$/.test(s) || s === '--exclude';
const written = (s: string) => (needsQuotes(s) && !/^ex:[^\s,+@:]+$/.test(s) ? `"${s}"` : s);

function countOf(index: SelectIndex, entries: Entry[], asked: boolean): number {
  const named = new Set(entries.flatMap((e) => e.ids));
  let count = 0;
  for (const id of withInside(index, named)) {
    const n = index.byId.get(id);
    if (n?.kind === 'exercise' && (!isFinished(n) || (asked && named.has(id)))) count++;
  }
  return count;
}

// The nicest text that means this entry and nothing else. Quotes do not switch off wildcards and a name cannot
// hold a quote, so such a character is written as ?, which is any one character.
function wordOf(index: SelectIndex, from: Book, entry: Entry): Word {
  if (entry.word) return entry.word;
  const matched = (text: string) => from.byKey.get(from.key(text)) ?? [];
  const usable = entry.texts.map((t) => t.trim().replace(/\s+/g, ' ')).filter((t) => t && !t.includes('"') && !isPattern(t) && matched(t).includes(entry));
  const text = usable.find((t) => matched(t).length === 1) ?? usable.at(-1);
  if (text !== undefined) return entry.word = { text: written(text), count: countOf(index, matched(text), entry.asked) };

  const masked = entry.texts[entry.texts.length - 1].replace(/^\s+|\s+$|["*?[\]]/g, '?').replace(/\s+/g, ' ');
  const mask = from.key(masked);
  const fits = (key: string) => key.length === mask.length && [...mask].every((c, i) => c === '?' || c === key[i]);
  return entry.word = { text: written(masked), count: countOf(index, from.entries.filter((e) => e.keys.some(fits)), entry.asked && !isPattern(masked)) };
}

// ---------- finding

// Smaller is better; -1 is no match.
function rankOf(entry: Entry, query: string): number {
  if (!query || entry.keys.includes(query)) return 0;
  const [best, ...others] = entry.find;
  if (best.startsWith(query)) return 1;
  if (best.includes(`-${query}`)) return 2;
  if (best.includes(query)) return 3;
  return others.some((s) => s.includes(query)) ? 4 : -1;
}

function find(index: SelectIndex, from: Book, typed: string, limit: number, worst = 4): Entry[] {
  const query = plain(typed);
  const ranked: { entry: Entry; rank: number; size: number; kind: number }[] = [];
  for (const entry of from.entries) {
    const rank = rankOf(entry, query);
    if (rank >= 0 && rank <= worst) ranked.push({ entry, rank, size: from.byCount ? wordOf(index, from, entry).count : 0, kind: kindRank(entry) });
  }
  ranked.sort((a, b) => a.rank - b.rank || b.size - a.size || a.kind - b.kind);  // else the list's order
  return ranked.slice(0, limit).map((r) => r.entry);
}

// ---------- the word at the caret

const STOP = /[\s,]/;
type Typed = {
  from: number; to: number;            // the whole word
  sign: string;                        // `+`, `2+` or `@` in front
  method: string; valueFrom: number;   // the filter as typed, without the colon
  value: string; valueTo: number;      // with its quotes
  after: string;                       // `+` or `+2` behind
};

function wordAt(text: string, caret: number): Typed {
  let from = 0, inQuote = false;
  for (let i = 0; i < caret; i++) {
    if (text[i] === '"') inQuote = !inQuote;
    else if (!inQuote && STOP.test(text[i])) from = i + 1;
  }
  // A quote that was just opened must not swallow the words behind the caret.
  const unclosed = inQuote && text.split('"').length % 2 === 0;
  let to = caret, open = inQuote && !unclosed;
  for (; to < text.length && (open || !STOP.test(text[to])); to++) if (text[to] === '"' && !unclosed) open = !open;

  const word = text.slice(from, to);
  const sign = /^(?:@|\d*\+)/.exec(word)?.[0] ?? '';
  const rest = word.slice(sign.length);
  // `c++` is no term: then all of it is the text to look for.
  const [, method = '', value, after = ''] = /^(?:([a-z_]+):)?("[^"]*"?|[^"+@]*)(\+\d*)?$/i.exec(rest) ?? [rest, '', rest, ''];
  const valueFrom = from + sign.length + (method ? method.length + 1 : 0);
  return { from, to, sign, method, valueFrom, value, valueTo: valueFrom + value.length, after };
}

const parses = (text: string) => { try { parse(text); return true; } catch { return false; } };
const unquoted = (s: string) => s.replaceAll('"', '');
// Quoted parts blanked out, at the same length.
const withoutQuoted = (s: string) => s.replace(/"[^"]*"?/g, (q) => '_'.repeat(q.length));

const pathOf = (index: SelectIndex, node: SelectNode) =>
  index.upward(node.id).slice(1).reverse().map((id) => index.byId.get(id)?.title ?? id).join(' > ');

function suggestionOf(index: SelectIndex, from: Book, entry: Entry, kind: 'name' | 'value', start: number, end: number): Suggestion {
  const { text, count } = wordOf(index, from, entry);
  return {
    kind, label: entry.label, note: entry.note, path: entry.node ? pathOf(index, entry.node) : '', count,
    from: start, to: end, insert: text, caret: start + text.length, open: false,
  };
}

function plainSuggestion(kind: 'filter' | 'next', label: string, note: string, from: number, to: number, insert: string, open: boolean): Suggestion {
  return { kind, label, note, path: '', count: null, from, to, insert, caret: from + insert.length, open };
}

function filtersFor(index: SelectIndex, typed: string, from: number, to: number): Suggestion[] {
  const query = lower(typed);
  return METHODS
    .filter((m) => m.startsWith(query) && (query || m !== 'ex') && book(index, m).entries.length)
    .map((m) => plainSuggestion('filter', `${m}:`, FILTER_NOTES[m], from, to, `${m}:`, true));
}

// `git basics` is two names. When a title starts that way, one name was probably meant.
function phrasesFor(index: SelectIndex, text: string, word: Typed, typed: string, limit: number): { entry: Entry; from: number }[] {
  if (!typed || word.sign || word.after || word.value.includes('"')) return [];
  const names = book(index, 'name');
  for (const words of [3, 2, 1]) {
    const before = new RegExp(`(?:^|\\s)((?:[^\\s,"+@:]+\\s+){${words}})$`).exec(text.slice(0, word.from))?.[1];
    if (!before || /(?:^|\s)--exclude\s/.test(before)) continue;
    const found = find(index, names, before + typed, limit, 2);
    if (found.length) return found.map((entry) => ({ entry, from: word.from - before.length }));
  }
  return [];
}

// ---------- examples for an empty line

const examplesKept = new WeakMap<SelectIndex, Suggestion[]>();

/** Up to five rules made from the learner's own map. Each picks at least one exercise. */
export function examples(index: SelectIndex): Suggestion[] {
  const kept = examplesKept.get(index);
  if (kept) return kept;
  const names = book(index, 'name');
  const word = (e: Entry) => wordOf(index, names, e).text;
  const size = (e: Entry) => wordOf(index, names, e).count;
  const biggest = (entries: Entry[]) => entries.filter((e) => size(e) > 0).sort((a, b) => size(b) - size(a)).slice(0, 5);
  const ofKinds = (...kinds: string[]) => biggest(names.entries.filter((e) => kinds.includes(e.note)));
  const areas = ofKinds('area').length ? ofKinds('area') : ofKinds('domain', 'skill', 'topic');
  const linked = biggest(names.entries.filter((e) => e.node && index.needs.has(e.node.id)).slice(0, 50));
  const parts = areas.flatMap((area) => (index.kids.get(area.ids[0]) ?? []).slice(0, 5).flatMap((id) => {
    const part = names.byKey.get(plain(id))?.find((e) => e.ids[0] === id);
    return part && size(part) > 0 && size(part) < size(area) ? [{ area, part }] : [];
  }));
  const values = (method: string) => {
    const from = book(index, method);
    return biggestIn(index, from).map((e) => ({ label: e.label, text: `${method}:${wordOf(index, from, e).text}` }));
  };

  type Option = { label: string; text: string; least?: number };
  // Of each line the first option that gives a result is used.
  const options: (() => Option[])[] = [
    () => areas.map((e) => ({ label: `Not started in ${e.label}`, text: `${word(e)},state:new` })),
    () => [{ label: 'In progress', text: 'state:progress' }],
    () => linked.map((e) => ({ label: `${e.label} and what to do first`, text: `+${word(e)}`, least: size(e) + 1 })),
    () => values('roadmap').map((v) => ({ label: `Roadmap ${v.label}`, text: v.text })),
    () => parts.slice(0, 5).map(({ area, part }) => ({ label: `${area.label}, leaving out ${part.label}`, text: `${word(area)} --exclude ${word(part)}` })),
    () => values('tag').map((v) => ({ label: `Tagged ${v.label}`, text: v.text })),
    () => areas.length > 1 ? [{ label: `${areas[0].label} or ${areas[1].label}`, text: `${word(areas[0])} ${word(areas[1])}` }] : [],
    () => values('set').map((v) => ({ label: `Set ${v.label}`, text: v.text })),
    () => [{ label: 'Not started', text: 'state:new' }],
    () => areas.map((e) => ({ label: `Everything in ${e.label}`, text: word(e) })),
    () => [{ label: 'Done', text: 'state:done' }],
  ];
  const made: Suggestion[] = [];
  for (const line of options) {
    if (made.length === EXAMPLES) break;
    for (const { label, text, least = 1 } of line()) {
      const count = select(index, text).picked.length;
      if (count < least) continue;
      made.push({ kind: 'example', label, note: text, path: '', count, from: 0, to: 0, insert: text, caret: text.length, open: false });
      break;
    }
  }
  examplesKept.set(index, made);
  return made;
}
const biggestIn = (index: SelectIndex, from: Book) =>
  [...from.entries].sort((a, b) => wordOf(index, from, b).count - wordOf(index, from, a).count).slice(0, 5);

// ---------- suggestions

/** What to offer at the caret, best first. Empty when there is nothing useful to say. */
export function suggest(index: SelectIndex, text: string, caret: number, limit = LIMIT): Suggestion[] {
  if (!text.trim()) {
    const made = examples(index).map((s) => ({ ...s, to: text.length }));
    if (made.length) return made.slice(0, limit);
  }
  const at = Math.max(0, Math.min(caret, text.length));
  const word = wordAt(text, at);
  if (text.slice(word.from, word.to) === '--exclude') return [];
  const coreFrom = word.from + word.sign.length;
  if (at < coreFrom || (at === coreFrom && at < word.to)) return [];

  // `@x+` is an error, so picking a name after @ also drops a + behind it.
  const valueTo = word.sign === '@' ? word.to : word.valueTo;
  const method = SAME_METHOD[lower(word.method)] ?? lower(word.method);
  const known = METHODS.includes(method);
  if (known && at < word.valueFrom) return word.value ? [] : filtersFor(index, text.slice(coreFrom, at), coreFrom, valueTo).slice(0, limit);

  const from = book(index, known ? method : 'name');
  const start = known ? word.valueFrom : coreFrom;
  const typed = unquoted(text.slice(start, at));
  const whole = unquoted(text.slice(start, word.valueTo)).trim();
  // `c++` and `"git` are close to a name, but not yet one the parser takes.
  const isWhole = whole !== '' && parses(text.slice(word.from, word.to));
  const named = isWhole ? from.byKey.get(from.key(whole)) ?? [] : [];
  const inValue = at <= word.valueTo;

  const next = at === word.to && (named.length || (isWhole && isPattern(whole))) ? nextFor(index, text, word) : [];
  const quoted = word.value.startsWith('"');
  const excluding = !known && !quoted && '--exclude'.startsWith(typed) ? excludeAt(text, word) : [];
  const filters = known || quoted || !inValue ? [] : filtersFor(index, word.method ? '' : typed, coreFrom, valueTo);

  const phrases = known || !inValue ? [] : phrasesFor(index, text, word, typed, limit);
  const taken = new Set(phrases.map((p) => p.entry));
  // Behind a +, as in `c+`, it can still be the start of a name with a + in it.
  const end = inValue ? valueTo : word.to;
  const already = (e: Entry) => inValue && named.length === 1 && named[0] === e;
  const found = find(index, from, typed, limit + taken.size + 1).filter((e) => !taken.has(e) && !already(e));
  const kind = known ? 'value' : 'name';
  const head = [...filters, ...excluding, ...next];
  const names = [
    ...phrases.map((p) => ({ entry: p.entry, start: p.from })),
    ...found.map((entry) => ({ entry, start })),
  ].slice(0, Math.max(0, limit - head.length));
  return [...head, ...names.map((n) => suggestionOf(index, from, n.entry, kind, n.start, end))].slice(0, limit);
}

/** The same offers, each number now what the whole rule would take with that offer in it. */
export function countInRule(index: SelectIndex, text: string, offers: Suggestion[]): Suggestion[] {
  return offers.map((s) => {
    const alone = !text.slice(0, s.from).trim() && !text.slice(s.to).trim();
    if (s.count === null || alone) return s;
    try { return { ...s, count: countPicked(index, accept(text, s).text) }; }
    catch { return { ...s, count: null }; }  // the rest of the rule cannot be read yet
  });
}

// What can follow a name that is complete.
function nextFor(index: SelectIndex, text: string, word: Typed): Suggestion[] {
  const next: Suggestion[] = [];
  if (!word.sign && index.needs.size) {
    const insert = `+${text.slice(word.from, word.to)}`;
    next.push(plainSuggestion('next', '+', 'what to do first', word.from, word.to, insert, false));
  }
  // The same words as readback() uses.
  if (text[word.to] !== ',') next.push(plainSuggestion('next', ',', 'only what is also in', word.to, word.to, ',', true));
  if (!text.slice(word.to).trim()) next.push(plainSuggestion('next', 'space', 'or', word.to, text.length, ' ', true));
  if (canExclude(text, word.to)) next.push(plainSuggestion('next', '--exclude', 'leave out', word.to, text.length, ' --exclude ', true));
  return next;
}

// At the start of a word: only behind a finished part.
function excludeAt(text: string, word: Typed): Suggestion[] {
  const before = text.slice(0, word.from);
  if (word.sign || !before.trim() || /,\s*$/.test(before) || !canExclude(text, word.to)) return [];
  return [plainSuggestion('next', '--exclude', 'leave out', word.from, text.length, '--exclude ', true)];
}

// Once, and only at the end: in the middle it would turn what follows into what is left out.
const canExclude = (text: string, end: number) => !text.slice(end).trim() && !/(?:^|\s)--exclude(?:\s|$)/.test(withoutQuoted(text));

// ---------- a typing slip

/** The first name or value nothing is called, and the closest one there is: `gti` gives Git. */
export function nearName(index: SelectIndex, text: string): Suggestion | null {
  const { include, exclude } = parse(text);
  for (const { method, value, pos, pattern } of [...include, ...exclude].flat()) {
    if (pattern) continue;
    const from = book(index, method ?? 'name');
    const typed = from.key(value);
    if (from.byKey.has(typed)) continue;
    const close = [...from.byKey].flatMap(([key, entries]) => {
      const weight = similarSpelling(typed, key)?.weight ?? 0;
      return weight ? entries.map((entry) => ({ entry, weight })) : [];
    });
    if (!close.length) continue;
    const [best] = close.sort((a, b) => b.weight - a.weight || kindRank(a.entry) - kindRank(b.entry));
    const [, before, typedValue] = /^((?:@|\d*\+)?(?:[a-z_]+:)?)("[^"]*"|[^"+@\s,]*)/i.exec(text.slice(pos))!;
    const start = pos + before.length;
    return suggestionOf(index, from, best.entry, method ? 'value' : 'name', start, start + typedValue.length);
  }
  return null;
}

// ---------- from the search box

/** The search text as a rule, or null when it does not look like one: no filter, no + on a word, no --exclude, or nothing matches. */
export function ruleFromSearch(index: SelectIndex, search: string): { text: string; selection: Selection } | null {
  const text = search.trim();
  if (!/[:+]|--exclude/.test(text)) return null;
  try {
    const { include, exclude } = parse(text);
    const isRule = exclude.length > 0 || include.flat().some((t) => t.method || t.before || t.after);
    const selection = isRule ? select(index, text) : null;
    return selection && selection.picked.length + selection.left.length ? { text, selection } : null;
  } catch {
    return null;  // a search is not a wrong rule
  }
}
