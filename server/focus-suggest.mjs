// `gh-md-editor focus suggest`: which exercises train the concepts a task needs, and which
// of those concepts are within the learner's reach. An agent picks from the answer and saves
// it with `focus create`. This only reads, calls no model and sends nothing outside.
import { LABEL, openFocus, selectRow } from './focus-cli.mjs';
import { jsonOnStdout, readSettings } from './learner-cli.mjs';
import { wordsOf } from './learner-search-rank.mjs';
import { fail, loadMap, placement, warnings } from './map-cli.mjs';
import { defaultHost } from './progress-sync.mjs';
import { DIFFICULTIES, isFinished, plain, select, SelectError, withInside } from './select-syntax.mjs';

const LIMIT = 8;
const USAGE = "usage: gh-md-editor focus suggest '<name or expression>'... [--limit <n>] [--json]";
const HELP = `${USAGE}
  Proposes exercises for the concepts a task needs, one group per concept. Changes nothing.
  Give each concept its own quotes: focus suggest exceptions "idempotent writes"
  A concept is a name on the Map, or an expression (focus select --help).

  known        already passed or marked done; not proposed
  ready        all that comes first is known
  one step     what is missing first is itself ready, and is proposed before it
  too far      more is missing than that; not proposed, the missing topics are named
  no exercise  on the Map, but nothing open to practise with
  not on the map

  --limit <n>  how many exercises to propose, ${LIMIT} unless given; what is cut is named
  --json       the same as data, with a \`draft\`: fill in its \`purpose\` and each \`why\`,
               remove what does not fit, and save it with: gh-md-editor focus create --file <draft.json>`;

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const unique = (list) => [...new Set(list)];

// ---------- finding a concept

const FILLER = new Set(['a', 'an', 'and', 'the', 'of', 'in', 'on', 'for', 'to', 'with', 'how']);
const stem = (word) => (word.length < 4 ? word : word.replace(/(ies|y)$/, 'i').replace(/(ing|ed|es|s|e)$/, ''));
const stems = (text) => unique(wordsOf(text).filter((w) => !FILLER.has(w)).map(stem));
const EXPRESSION = /[+@:*?"[\]]|\S,\S|\s--exclude\s/;

// Every word of one name is in the other: "retry" and "Retries with backoff".
function closeTo(asked, nodes) {
  const want = stems(asked);
  const extra = (node) => {
    const have = stems(node.title);
    const shared = want.filter((w) => have.includes(w)).length;
    return shared && shared === Math.min(want.length, have.length) ? want.length + have.length - 2 * shared : Infinity;
  };
  return nodes.map((node) => ({ node, extra: extra(node) })).filter((m) => m.extra < Infinity)
    .sort((a, b) => a.extra - b.extra).map((m) => m.node);
}

function nearestName(asked, topics, index, nearName) {
  const want = stems(asked);
  const shared = (n) => stems(n.title).filter((w) => want.includes(w)).length;
  const best = topics.reduce((top, n) => (shared(n) > (top ? shared(top) : 0) ? n : top), null);
  return best?.title ?? nearName(index, `"${asked.replaceAll('"', '')}"`)?.label ?? null;
}

// { asked, title, node, targets, match, others, near }; `node` is null when it is not on the Map.
function findConcept(asked, index, unplaced, nearName) {
  const topics = index.nodes.filter((n) => n.kind !== 'exercise' && n.id !== unplaced);
  const found = (match, [first, ...rest]) => ({ asked, title: first.title, node: first.id, targets: [first.id], match, others: rest.slice(0, 3).map((n) => ({ id: n.id, title: n.title })) });
  // Two roadmaps can use one name: the one with something to practise with comes first.
  const isEmpty = (n) => ![...withInside(index, [n.id])].some((id) => index.byId.get(id).kind === 'exercise');
  const exact = topics.filter((n) => n.id === asked || plain(n.title) === plain(asked)).sort((a, b) => (b.id === asked) - (a.id === asked) || isEmpty(a) - isEmpty(b));
  if (exact.length) return found('name', exact);
  if (EXPRESSION.test(asked)) {
    const { picked, left } = select(index, asked);
    const targets = [...picked, ...left];
    return { asked, title: asked, node: null, targets, match: targets.length ? 'expression' : null, others: [], near: null };
  }
  const close = closeTo(asked, topics);
  if (close.length) return found('close', close);
  const exercises = closeTo(asked, index.nodes.filter((n) => n.kind === 'exercise')).map((n) => n.id);
  if (exercises.length) return { asked, title: asked, node: null, targets: exercises, match: 'exercise name', others: [], near: null };
  return { asked, title: asked, node: null, targets: [], match: null, others: [], near: nearestName(asked, topics, index, nearName) };
}

// ---------- what is within reach

function reachOf(graph, index) {
  const insideOf = (ids) => withInside(index, ids);
  const exercisesOf = (ids) => [...insideOf(ids)].map((id) => index.byId.get(id)).filter((n) => n.kind === 'exercise');
  const openOf = (ids) => exercisesOf(ids).filter((n) => !isFinished(n));

  // How we know it: a grader pass is the strongest, a mark by hand the weakest. Null: not known.
  const knownBy = (id, seen = new Set()) => {
    if (seen.has(id)) return null;
    seen.add(id);
    const node = graph.node(id);
    if (node.progress === 'skip') return 'skipped';
    const done = exercisesOf([id]).filter((n) => n.state === 'done');
    const proof = done.some((n) => n.byHand === false) ? 'passed' : done.some((n) => n.byHand === undefined) ? 'done, not known if graded' : 'self-marked';
    if (node.progress === 'done' || node.progress === 'claimed') return proof;
    // One pass proves a topic. It does not prove a whole skill or area: every part must be known.
    const parts = graph.children(id).filter((kid) => graph.node(kid).kind !== 'exercise');
    if (parts.length) return parts.every((kid) => knownBy(kid, seen)) ? proof : null;
    return done.length ? proof : null;
  };

  // The direct "do first" topics of an item, also those listed on what holds it or on its parts.
  const needsOf = (ids) => {
    const own = new Set([...insideOf(ids), ...ids.flatMap((id) => index.upward(id))]);
    const links = [...own].flatMap((id) => index.needs.get(id) ?? []).filter((l) => !own.has(l.id));
    return unique(links.map((l) => l.id)).map((id) => ({ id, title: graph.node(id).title, known: knownBy(id), guess: links.every((l) => l.id !== id || l.guess) }));
  };
  const missingOf = (ids) => needsOf(ids).filter((n) => !n.known);

  function chainOf(ids, seen = new Set()) {
    return missingOf(ids).flatMap((n) => {
      if (seen.has(n.id)) return [];
      seen.add(n.id);
      return [...chainOf([n.id], seen), n.title];
    });
  }

  function classify(concept) {
    const { targets, node } = concept;
    if (!targets.length) return { reach: 'not on the map', known: null, needs: [], chain: [] };
    const known = node ? knownBy(node) : openOf(targets).length || !exercisesOf(targets).some((n) => n.state === 'done') ? null : 'done';
    const needs = needsOf(targets);
    const missing = needs.filter((n) => !n.known);
    const tooFar = missing.some((n) => missingOf([n.id]).length);
    const reach = known ? 'known' : tooFar ? 'too far' : !openOf(targets).length ? 'no exercise' : missing.length ? 'one step' : 'ready';
    return { reach, known, needs, chain: tooFar ? chainOf(targets) : [] };
  }
  return { classify, openOf, exercisesOf };
}

// ---------- the proposal

// What must come first gets a group of its own, before the concept that needs it.
function groupsOf(concepts, reach, graph) {
  const groups = [];
  const add = (concept, neededFor) => {
    const key = concept.node ?? `asked:${plain(concept.asked)}`;
    const there = groups.find((g) => g.key === key);
    if (there) return;
    const judged = reach.classify(concept);
    if (['one step', 'no exercise'].includes(judged.reach)) {
      for (const n of judged.needs.filter((need) => !need.known)) {
        const asked = concepts.find((c) => c.node === n.id);
        add(asked ?? { asked: null, title: n.title, node: n.id, targets: [n.id], match: 'comes first', others: [], near: null }, concept.title);
      }
    }
    groups.push({ key, ...concept, ...judged, neededFor: concept.asked === null ? neededFor : null, kind: concept.node && graph.node(concept.node).kind });
  };
  concepts.forEach((c) => add(c, null));
  return groups;
}

const rankOf = (node, aim) => {
  const level = DIFFICULTIES.indexOf(node.difficulty);
  const above = !!aim && level > DIFFICULTIES.indexOf(aim);
  return { above, order: (above ? 10 : 0) + (level < 0 ? 1 : level) };
};

// One exercise per concept in turn, so a long concept cannot push another one out.
function takeInTurn(groups, limit) {
  const taken = new Set();
  const longest = Math.max(0, ...groups.map((g) => g.exercises.length));
  for (let turn = 0; turn < longest; turn++) {
    for (const g of groups) if (g.exercises[turn] && taken.size < limit) taken.add(g.exercises[turn].id);
  }
  return taken;
}

async function activeItems(missing) {
  try {
    const { focus } = await openFocus();
    return new Set(focus.sessions[focus.active]?.items ?? []);
  } catch (e) {
    missing.push({ source: 'sessions', what: 'focus sessions', why: e.message });
    return new Set();
  }
}

async function suggest(asked, limit) {
  const data = await loadMap();
  const missing = [...data.missing];
  // A server started before an update still answers without them.
  if (!data.hasLevel) missing.push({ source: 'level', what: 'your level and recent struggles', why: 'the running server is older than this command: restart it' });
  const inFocus = await activeItems(missing);
  const { nearName, selectIndex } = await placement();
  const graph = data.build(data.guesses);
  const index = selectIndex(graph, [], String((await readSettings())['sync.host'] ?? '') || defaultHost());
  const reach = reachOf(graph, index);
  const groups = groupsOf(asked.map((name) => findConcept(name, index, data.UNPLACED_ID, nearName)), reach, graph);

  const used = new Set();
  for (const g of groups) {
    const isProposed = ['ready', 'one step'].includes(g.reach) || (g.reach === 'no exercise' && g.targets.length > 0);
    const open = reach.openOf(g.targets).map((n) => ({ n, ...rankOf(n, data.aim?.difficulty) })).sort((a, b) => a.order - b.order);
    g.leftOut = reach.exercisesOf(g.targets).filter(isFinished).map((n) => selectRow(graph, index, n.id));
    g.exercises = !isProposed ? [] : open.filter(({ n }) => !used.has(n.id)).map(({ n, above }) => ({
      ...selectRow(graph, index, n.id), difficulty: n.difficulty ?? null, topics: index.upward(n.id).slice(1).filter((id) => id !== data.UNPLACED_ID).map((id) => ({ id, title: graph.node(id).title })),
      why: g.asked === null ? `trains ${g.title}, which comes before ${g.neededFor}` : `trains ${g.title}`,
      aboveLevel: above, inActiveFocus: inFocus.has(n.id),
    }));
    g.exercises.forEach((x) => used.add(x.id));
    g.notProposed = isProposed ? 0 : open.length;
    g.struggled = data.struggles.some((s) => withInside(index, g.targets).has(s.node));
  }

  const taken = takeInTurn(groups, limit);
  const cut = groups.flatMap((g) => g.exercises.filter((x) => !taken.has(x.id)));
  // A concept that lost all its exercises to the limit must not look like one without any.
  const isInDraft = (g) => !['known', 'too far'].includes(g.reach) && (g.reach === 'no exercise' || g.reach === 'not on the map' || g.exercises.some((x) => taken.has(x.id)));
  for (const g of groups) { g.inDraft = isInDraft(g); g.exercises = g.exercises.filter((x) => taken.has(x.id)); }
  const kept = groups.filter((g) => g.inDraft);
  const draft = {
    title: oneLine(`Fundamentals: ${groups.filter((g) => g.asked !== null).map((g) => g.title).join(', ')}`).slice(0, 120), purpose: '',
    items: kept.flatMap((g) => g.exercises.map((x) => x.id)),
    concepts: kept.slice(0, 50).map((g) => ({ node: g.node, title: g.title.slice(0, 300), why: '', items: g.exercises.map((x) => x.id) })),
    by: { kind: 'agent', name: 'agent' },
  };
  return { root: data.root, from: data.from, elsewhere: data.elsewhere, missing, level: data.aim?.difficulty ?? null, concepts: groups.map(({ key: _, targets: __, ...g }) => g), cut, draft };
}

// ---------- text

function headOf(g) {
  const known = g.needs.filter((n) => n.known).map((n) => `${n.title} (${n.known})`);
  const lacking = g.needs.filter((n) => !n.known).map((n) => n.title);
  const guessed = g.needs.filter((n) => n.guess).map((n) => n.title);
  return [
    g.reach === 'not on the map' ? 'not on the map, no exercise' : g.reach === 'known' ? `known (${g.known})` : g.reach,
    g.reach === 'too far' ? `first: ${g.chain.join(' > ')}` : lacking.length && `needs ${lacking.join(', ')}, above`,
    known.length && `builds on ${known.join(', ')}`,
    guessed.length && `guessed link: ${guessed.join(', ')}`,
    g.asked === null && `not asked for, comes before ${g.neededFor}`,
    g.match === 'close' && `close match for "${g.asked}", check that it fits`,
    g.match === 'exercise name' && 'not on the map, found by exercise name',
    g.others.length && `also close: ${g.others.map((o) => `${o.title} [${o.id}]`).join(', ')}`,
    g.near && `nearest name: ${g.near}`,
    g.reach === 'ready' && !g.needs.length && (g.node ? 'no "do first" links on the map: check this yourself' : 'no "do first" links lead outside it: check this yourself'),
    g.struggled && 'recent struggle here',
    g.notProposed > 0 && `${g.notProposed} open, not proposed`,
  ].filter(Boolean);
}

function render(d) {
  const line = (x) => ['    ', x.id, oneLine(x.title), LABEL[x.state](x), x.difficulty ?? 'no level', [x.aboveLevel && 'above your level', x.inActiveFocus && "in today's focus"].filter(Boolean).join(', '), x.path ?? ''].join('\t').trimEnd();
  const topic = (g) => (g.node ? `${oneLine(g.title)} [${g.node}]` : oneLine(g.title));
  const done = new Set(d.concepts.flatMap((g) => g.leftOut.map((x) => x.id)));
  return [
    ...warnings(d),
    ...d.concepts.flatMap((g, n) => [[n + 1, topic(g), headOf(g).map(oneLine).join('; ')].join('\t'), ...g.exercises.map(line)]),
    `proposed: ${d.draft.items.length} exercises; your level: ${d.level ?? 'not known yet'}`,
    ...(done.size ? [`left out, finished, archived or skipped: ${done.size}: ${[...done].join(' ')}`] : []),
    ...(d.cut.length ? [`cut by --limit: ${d.cut.map((x) => x.id).join(' ')}`] : []),
    'nothing is saved: --json gives a draft for gh-md-editor focus create',
  ].join('\n');
}

function readArgs(argv) {
  const asked = [];
  let limit = LIMIT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') continue;
    if (arg === '--limit' || arg.startsWith('--limit=')) {
      const value = arg === '--limit' ? argv[++i] : arg.slice(8);
      if (!/^[1-9]\d{0,2}$/.test(value ?? '')) throw fail(`--limit needs a number from 1 to 999\n${USAGE}`, 2);
      limit = Number(value);
    } else if (arg.startsWith('-')) throw fail(`unknown argument ${/^-+[\w-]*/.exec(arg)[0]}\n${USAGE}`, 2);
    else if (arg.trim()) asked.push(oneLine(arg));
  }
  if (!asked.length) throw fail(`name at least one concept\n${USAGE}`, 2);
  return { asked: unique(asked), limit };
}

// Exit 0 also when nothing is found; 1 when the data did not load, 2 for bad usage, 3 when exercises are off.
export async function runSuggest(argv) {
  if (argv.some((a) => a === '--help' || a === '-h')) { console.log(HELP); return 0; }
  const json = argv.includes('--json');
  const print = json ? jsonOnStdout() : console.log;
  try {
    const { asked, limit } = readArgs(argv);
    const { elsewhere, missing, ...rest } = await suggest(asked, limit);
    print(json ? JSON.stringify({ complete: !missing.length, missing, ...rest }, null, 2) : render({ elsewhere, missing, ...rest }));
    return 0;
  } catch (e) {
    console.error(e instanceof SelectError ? `${e.message}${e.fix ? `\nfix: ${e.fix}` : ''}` : e.message);
    return e instanceof SelectError ? 2 : [2, 3].includes(e.code) ? e.code : 1;
  }
}
