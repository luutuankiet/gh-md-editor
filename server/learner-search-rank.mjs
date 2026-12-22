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
const FIELD_WEIGHT = {
  title: 3, aliases: 2, tags: 2, principle: 2, pattern: 2, summary: 2, blurb: 2, topic: 2,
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
  ['mock', 'stub', 'test double', 'simulate'],
  ['single sign on', 'sso', 'oidc', 'openid connect', 'oauth', 'social login'],
  ['rate limit', 'throttle', 'concurrency cap'],
  ['supervisor', 'auto restart', 'self healing', 'process manager'],
  ['mutex', 'mutual exclusion', 'lock'],
  ['back pressure', 'backpressure', 'flow control'],
  ['memoization', 'memoize', 'memoise', 'cached result'],
  ['continuous integration', 'ci'],
  ['infrastructure as code', 'iac', 'terraform'],
  ['regular expression', 'regex', 'regexp'],
  ['environment variable', 'env var'],
  ['foreign key', 'fk'],
  ['primary key', 'pk'],
  ['common table expression', 'cte'],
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

function closeness(typed, word) {
  if (typed === word) return { how: 'exact', weight: 1 };
  if (word.startsWith(typed)) return { how: 'prefix', weight: PREFIX_WEIGHT * (typed.length / word.length) };
  const allowed = typed.length < 3 ? 0 : typed.length < 6 ? 1 : 2;
  if (!allowed || Math.abs(typed.length - word.length) > allowed) return null;
  const edits = editDistance(typed, word);
  return edits <= allowed ? { how: 'typo', weight: TYPO_WEIGHT * (1 - edits / typed.length) } : null;
}

export function buildIndex(items, aliasGroups = ALIAS_GROUPS) {
  const groups = aliasGroups.map((phrases) => phrases.map(phraseKey));
  const fields = Object.entries(FIELD_WEIGHT).map(([name, weight]) => {
    const postings = new Map();
    const lengths = [];
    const add = (term, doc) => {
      if (!postings.has(term)) postings.set(term, new Map());
      const docs = postings.get(term);
      docs.set(doc, (docs.get(doc) ?? 0) + 1);
    };
    items.forEach((item, doc) => {
      const value = name === 'title' ? item.title : item.fields[name];
      const words = wordsOf(value);
      lengths.push(words.length);
      for (const word of words) add(word, doc);
      // `~3` cannot be typed: wordsOf drops the tilde.
      if (words.length) for (const { group } of groupsIn(value, groups)) add(`~${group}`, doc);
    });
    const filled = lengths.filter(Boolean).length || 1;
    return { name, weight, postings, lengths, average: lengths.reduce((sum, n) => sum + n, 0) / filled || 1 };
  });
  const vocabulary = [...new Set(fields.flatMap((f) => [...f.postings.keys()]))].filter((term) => term[0] !== '~');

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
  return { items, fields, vocabulary, neighbours, groups };
}

// → ranked [{ item, score, words, matched, reason, via }]. `words` are the typed
// words the item itself holds; `matched` are those words as the item spells them; `reason` is its strongest field match, null when only
// a link brought it in; `via` is then the linked item that matched.
export function rank(index, query) {
  const { items, fields, vocabulary, neighbours, groups } = index;
  const own = items.map(() => ({ score: 0, words: new Set(), matched: new Set(), reason: null, best: 0 }));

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
        for (const word of typedWords) row.words.add(word);
        if (how !== 'alias' && !FILLER.has(term)) row.matched.add(term);
        if (gain > row.best) {
          row.best = gain;
          row.reason = { field: field.name, how, term, group: how === 'alias' ? Number(term.slice(1)) : null };
        }
      }
    }
  };

  const typedWords = [...new Set(wordsOf(query))];
  for (const typed of typedWords) {
    const share = FILLER.has(typed) ? FILLER_WEIGHT : 1;
    for (const word of vocabulary) {
      const match = closeness(typed, word);
      if (match) addTerm(word, match.how, match.weight * share, [typed]);
    }
  }
  for (const { group, words } of groupsIn(query, groups)) {
    addTerm(`~${group}`, 'alias', ALIAS_WEIGHT, typedWords.filter((w) => words.has(singular(w))));
  }

  const out = [];
  own.forEach((row, doc) => {
    let link = null;
    for (const near of neighbours[doc]) {
      if (own[near.doc].score > (link ? own[link.doc].score : 0)) link = near;
    }
    const score = row.score + LINK_WEIGHT * (link ? own[link.doc].score : 0);
    if (!score) return;
    const via = !row.score && link ? { item: items[link.doc], relation: link.relation, forward: link.forward } : null;
    out.push({ item: items[doc], score, words: [...row.words], matched: [...row.matched], reason: row.reason, via });
  });
  return out.sort((x, y) => y.score - x.score || x.item.id.localeCompare(y.item.id));
}

// True when one item holds every word that carries meaning.
export function hasFullMatch(ranked, query) {
  const content = wordsOf(query).filter((word) => !FILLER.has(word));
  return content.length > 0 && ranked.some((row) => content.every((word) => row.words.includes(word)));
}
