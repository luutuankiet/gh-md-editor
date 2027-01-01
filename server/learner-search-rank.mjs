// Keyword ranking for learner search: BM25 over weighted fields, plus part of
// the best linked neighbour's score. Pure functions, no files and no network.
//
// An item is { id, title, fields: { name: text | text[] }, links: [{ to, relation }] }.

const K1 = 1.2;
const B = 0.75;
const PREFIX_WEIGHT = 0.375;
const TYPO_WEIGHT = 0.45;
const ALIAS_WEIGHT = 0.6;
const LINK_WEIGHT = 0.3;
const FILLER_WEIGHT = 0.3;
const TOGETHER_WORDS = 30; // about two sentences
const CLOSE_SCORE = 0.5; // share of the best focused score that also counts as strong
const FIELD_WEIGHT = {
  title: 3, aliases: 2, tags: 2, principle: 2, pattern: 2, summary: 2, blurb: 2, topic: 2, topicTitle: 2,
  about: 1, task: 1, readme: 1, code: 1, roadmap: 1,
};
// `this`, `with`, `for` and `while` stay full words: they are also code.
const FILLER = new Set('a an and are as at be by do does how i in inside into is it my of on or out the then to what when where which who why after before'.split(' '));

// Names for the same idea. Each line is one group; any phrase in it finds the others.
export const ALIAS_GROUPS = [
  ['accessibility', 'a11y', 'wcag', 'screen reader'],
  ['internationalization', 'i18n', 'localization', 'l10n'],
  ['kubernetes', 'k8s'],
  ['slowly changing dimension', 'scd'],
  ['window function', 'partition by', 'row_number', 'dense_rank'],
  ['generator', 'yield'],
  ['mock', 'stub', 'test double'],
  ['single sign on', 'sso', 'oidc', 'openid connect', 'oauth'],
  ['rate limit', 'throttle'],
  ['mutex', 'mutual exclusion', 'lock'],
  ['back pressure', 'backpressure', 'flow control'],
  ['memoization', 'memoize', 'memoise'],
  ['continuous integration', 'ci'],
  ['infrastructure as code', 'iac', 'terraform'],
  ['regular expression', 'regex', 'regexp'],
  ['environment variable', 'env var'],
  ['foreign key', 'fk'],
  ['primary key', 'pk'],
  ['common table expression', 'cte'],
  ['revert', 'undo', 'roll back', 'rollback'],
];

export const wordsOf = (value) => [value ?? ''].flat().join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const singular = (word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word);
const phraseKey = (value) => ` ${wordsOf(value).map(singular).join(' ')} `;

// → for each group the text names, its number and the words of the text that named it.
function groupsIn(text, groups) {
  const key = phraseKey(text);
  const found = [];
  groups.forEach((phrases, group) => {
    const words = phrases.filter((p) => key.includes(p)).flatMap((p) => p.trim().split(' '));
    if (words.length) found.push({ group, words: new Set(words) });
  });
  return found;
}

// Edits between two words; a swap of neighbours counts as one.
function editDistance(a, b) {
  let before = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    before = last;
    last = row;
  }
  return last[b.length];
}

// The typed word itself, the start of a longer word, or its singular or plural.
function closeness(typed, word) {
  if (typed === word) return { how: 'exact', weight: 1 };
  if (word.startsWith(typed)) return { how: 'prefix', weight: PREFIX_WEIGHT * (typed.length / word.length) };
  if (singular(typed) === singular(word)) return { how: 'prefix', weight: TYPO_WEIGHT * (1 - 1 / typed.length) };
  return null;
}

// A likely typing slip: one edit, two in a long word. People rarely get the first letter
// wrong, so a different one counts as a further edit, unless the first two are swapped.
export function similarSpelling(typed, word) {
  const allowed = typed.length < 3 ? 0 : typed.length < 7 ? 1 : 2;
  if (!allowed || Math.abs(typed.length - word.length) > allowed) return null;
  const swapped = typed[0] === word[1] && typed[1] === word[0];
  const edits = editDistance(typed, word) + (typed[0] === word[0] || swapped ? 0 : 1);
  return edits <= allowed ? { how: 'typo', weight: TYPO_WEIGHT * (1 - edits / typed.length) } : null;
}

// True when `needed` typed words all occur within TOGETHER_WORDS neighbouring words.
// `typedAt(i)` gives the typed words that the text's word `i` stands for.
function together(length, typedAt, needed) {
  const seen = []; // [position, typed word], oldest first
  const counts = new Map();
  let from = 0;
  for (let i = 0; i < length; i++) {
    for (const typed of typedAt(i)) {
      seen.push([i, typed]);
      counts.set(typed, (counts.get(typed) ?? 0) + 1);
    }
    for (; from < seen.length && seen[from][0] <= i - TOGETHER_WORDS; from++) {
      const [, typed] = seen[from];
      if (counts.get(typed) === 1) counts.delete(typed);
      else counts.set(typed, counts.get(typed) - 1);
    }
    if (counts.size === needed) return true;
  }
  return false;
}

export function buildIndex(items, aliasGroups = ALIAS_GROUPS) {
  const groups = aliasGroups.map((phrases) => phrases.map(phraseKey));
  const fields = Object.entries(FIELD_WEIGHT).map(([name, weight]) => {
    const postings = new Map();
    const lengths = [];
    const texts = []; // only long fields need their word order
    const add = (term, doc) => {
      if (!postings.has(term)) postings.set(term, new Map());
      const docs = postings.get(term);
      docs.set(doc, (docs.get(doc) ?? 0) + 1);
    };
    items.forEach((item, doc) => {
      const value = name === 'title' ? item.title : item.fields[name];
      const words = wordsOf(value);
      lengths.push(words.length);
      if (weight === 1) texts.push(words);
      for (const word of words) add(word, doc);
      // `~3` cannot be typed: wordsOf drops the tilde.
      if (words.length) for (const { group } of groupsIn(value, groups)) add(`~${group}`, doc);
    });
    const filled = lengths.filter(Boolean).length || 1;
    return { name, weight, postings, lengths, texts, average: lengths.reduce((sum, n) => sum + n, 0) / filled || 1 };
  });
  const vocabulary = [...new Set(fields.flatMap((f) => [...f.postings.keys()]))].filter((term) => term[0] !== '~');
  const known = new Set(vocabulary);

  const at = new Map(items.map((item, doc) => [item.id, doc]));
  const neighbours = items.map(() => []);
  items.forEach((item, doc) => {
    for (const { to, relation } of item.links ?? []) {
      const other = at.get(to);
      if (other === undefined || other === doc) continue;
      neighbours[doc].push({ doc: other, relation, forward: true });
      neighbours[other].push({ doc, relation, forward: false });
    }
  });
  return { items, fields, vocabulary, known, neighbours, groups };
}

const byRank = (x, y) => y.focused - x.focused || y.strong - x.strong || y.score - x.score;

// → ranked [{ item, score, full, strong, words, matched, reason, via }]. `full`: the
// item holds every typed word that carries meaning, none of them only through a similar
// spelling. An item that holds them all, similar spellings included, is focused when its
// title, summary and other short fields hold them all, or one passage of a long field
// does; words scattered through a long text say little. `strong`: focused, linked to a
// focused item, or scored close to the best focused one; with no focused item every row
// is strong. Strong rows come first, then the score decides. `words` are the typed
// words the item itself holds; `matched` are those words as the item spells them; `reason` is its strongest field match, null when only
// a link brought it in; `via` is then the linked item that matched. `sure` counts the
// typed words that carry meaning and that the item holds without a guessed spelling.
export function rank(index, query) {
  const { items, fields, vocabulary, known, neighbours, groups } = index;
  const own = items.map(() => ({ score: 0, words: new Set(), short: new Set(), matched: new Set(), reason: null, best: 0 }));

  const addTerm = (term, how, weight, typedWords) => {
    for (const field of fields) {
      const docs = field.postings.get(term);
      if (!docs) continue;
      const idf = Math.log(1 + (items.length - docs.size + 0.5) / (docs.size + 0.5));
      for (const [doc, count] of docs) {
        const tf = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * field.lengths[doc]) / field.average));
        const gain = field.weight * weight * idf * tf;
        const row = own[doc];
        row.score += gain;
        for (const word of typedWords) {
          row.words.add(word);
          if (field.weight > 1) row.short.add(word);
        }
        if (how !== 'alias' && !FILLER.has(term)) row.matched.add(term);
        if (gain > row.best) {
          row.best = gain;
          row.reason = { field: field.name, how, term, group: how === 'alias' ? Number(term.slice(1)) : null };
        }
      }
    }
  };

  const typedWords = [...new Set(wordsOf(query))];
  const named = groupsIn(query, groups);
  const hasAlias = (typed) => named.some(({ group, words }) => words.has(singular(typed)) && fields.some((f) => f.postings.has(`~${group}`)));
  const guessed = new Set(); // typed words found only through a similar spelling
  const typedFor = new Map(); // word in the index → content words it stands for
  for (const typed of typedWords) {
    const share = FILLER.has(typed) ? FILLER_WEIGHT : 1;
    // A similar spelling is a guess, so it is tried only when nothing else holds the word.
    const guess = !known.has(typed) && !hasAlias(typed) && !vocabulary.some((word) => closeness(typed, word));
    if (guess) guessed.add(typed);
    for (const word of vocabulary) {
      const match = guess ? similarSpelling(typed, word) : closeness(typed, word);
      if (!match) continue;
      addTerm(word, match.how, match.weight * share, [typed]);
      if (!FILLER.has(typed)) typedFor.set(word, [...(typedFor.get(word) ?? []), typed]);
    }
  }
  const aliases = []; // phrases as word lists, with the typed words each one stands for
  for (const { group, words } of named) {
    const naming = typedWords.filter((w) => words.has(singular(w)));
    addTerm(`~${group}`, 'alias', ALIAS_WEIGHT, naming);
    for (const phrase of groups[group]) aliases.push({ phrase: phrase.trim().split(' '), typed: naming.filter((w) => !FILLER.has(w)) });
  }

  const content = typedWords.filter((word) => !FILLER.has(word));
  const guesses = content.some((word) => guessed.has(word));
  const holdsAll = own.map((row) => content.length > 0 && content.every((word) => row.words.has(word)));
  const focused = own.map((row, doc) => {
    if (!holdsAll[doc]) return false;
    if (content.every((word) => row.short.has(word))) return true;
    return fields.some(({ weight, texts }) => {
      if (weight > 1) return false;
      const text = texts[doc];
      const typedAt = (i) => [
        ...(typedFor.get(text[i]) ?? []),
        ...aliases.flatMap(({ phrase, typed }) => (phrase.every((word, k) => singular(text[i + k] ?? '') === word) ? typed : [])),
      ];
      return together(text.length, typedAt, content.length);
    });
  });
  const out = [];
  own.forEach((row, doc) => {
    let link = null;
    for (const near of neighbours[doc]) {
      if (own[near.doc].score > (link ? own[link.doc].score : 0)) link = near;
    }
    const score = row.score + LINK_WEIGHT * (link ? own[link.doc].score : 0);
    if (!score) return;
    const via = !row.score && link ? { item: items[link.doc], relation: link.relation, forward: link.forward } : null;
    const strong = focused[doc] || neighbours[doc].some((near) => focused[near.doc]);
    out.push({ item: items[doc], score, full: holdsAll[doc] && !guesses, focused: focused[doc], strong, sure: content.filter((word) => row.words.has(word) && !guessed.has(word)).length, words: [...row.words], matched: [...row.matched], reason: row.reason, via });
  });
  const best = Math.max(0, ...out.filter((row) => row.focused).map((row) => row.score));
  for (const row of out) row.strong ||= row.score >= CLOSE_SCORE * best;
  return out.sort((x, y) => byRank(x, y) || x.item.id.localeCompare(y.item.id));
}

// True when one item holds every word that carries meaning; a similar spelling does not count.
export const hasFullMatch = (ranked) => ranked.some((row) => row.full);

const GROUP_OF = { exercise: 'exercises', skill: 'skills' };
const groupOf = (row) => GROUP_OF[row.item.kind] ?? 'topics';

// The result groups by their best row; on a tie exercises go first.
export function groupOrder(ranked) {
  const best = new Map();
  for (const row of ranked) if (!best.has(groupOf(row))) best.set(groupOf(row), row);
  return [...best].sort(([a, x], [b, y]) => byRank(x, y) || (b === 'exercises') - (a === 'exercises'))
    .map(([group]) => group);
}

// ---------- a name, as opposed to words

// The name in what was typed: without quotes, backticks or the `ex:` that
// `brief` and `focus` print before an exercise's id, and for a pasted
// exercise link the exercise it opens, with its project folder when it has one.
export function typedName(query) {
  const text = query.trim().replace(/^["'`]+|["'`]+$/g, '').trim().replace(/^ex:(?=\S)/, '');
  const params = /^\S*\?\S*$/.test(text) ? new URLSearchParams(text.slice(text.indexOf('?') + 1).split('#')[0]) : null;
  const linked = params?.get('exercise');
  if (!linked) return text;
  const folder = params.get('folder');
  return folder && linked.split('/').length === 2 ? `${folder}/teaching-exercises/${linked}` : linked;
}

// One folder name or title: [its number or null, its words].
function namePart(part) {
  const [, number, words] = /^(?:(\d+) )?(.*)$/.exec(part.toLowerCase().replace(/[-_\s]+/g, ' ').trim());
  return [number ? Number(number) : null, words];
}
const nameParts = (name) => String(name ?? '').split('/').filter(Boolean).map(namePart);
// A number counts only when both sides have one.
const samePart = ([n, words], [m, other]) => words === other && (n === null || m === null || n === m);
const samePath = (a, b) => a.length === b.length && a.every((part, i) => samePart(part, b[i]));
const endsWith = (long, short) => samePath(long.slice(-short.length), short);

// How `name` names this item: 'title', 'folder', or null when it does not.
export function nameMatchOf(item, name) {
  const typed = nameParts(name);
  if (!typed.length) return null;
  if (item.kind !== 'exercise') return [item.title, item.displayTitle].some((t) => t && samePath(nameParts(t), typed)) ? 'title' : null;
  const spaced = !/[-_/]|^\d/.test(name);
  // A title shows no number, so a typed one is checked against the folder's.
  const [number] = typed.at(-1);
  const [own] = namePart(item.title);
  if (number !== null && own !== null && number !== own) return null;
  const titles = [[item.displayTitle], [item.displayPlace, item.displayTitle]];
  if (titles.some((t) => samePath(t.flatMap(nameParts), typed))) return spaced ? 'title' : 'folder';
  const folder = nameParts(`${item.place}/${item.title}`);
  if (typed.length <= 2) return endsWith(folder, typed) ? 'folder' : null;
  // Another host's row carries no path, so its set and folder decide.
  if (item.remote) return endsWith(typed, folder) ? 'folder' : null;
  const at = nameParts(item.open.path);
  return endsWith(at, typed) || (at.length > 2 && endsWith(typed, at)) ? 'folder' : null;
}

// A folder name or path typed on its own, such as `set/02-name`.
export const looksLikeName = (name) => /^[^\s?]*[\p{L}\p{N}][-_/][\p{L}\p{N}][^\s?]*$/u.test(name);
