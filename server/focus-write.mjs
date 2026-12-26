// `gh-md-editor focus create | change | remove`: plan a focus session from the command line.
// Each one goes through a running server, which locks the file, updates open pages and syncs.
// Nothing here makes a session active, so today's focus and its timer stay as they are.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { text } from 'node:stream/consumers';
import { findSession, idOf, linkNote, linkOf, openFocus, stateIn } from './focus-cli.mjs';
import { jsonOnStdout } from './learner-cli.mjs';
import { fail, loadMap, patchServer, warnings } from './map-cli.mjs';

const USAGE = {
  create: 'usage: gh-md-editor focus create --file <draft.json> [--again] [--dry-run] [--json]',
  change: "usage: gh-md-editor focus change '<id or link>' --file <draft.json> [--even-active] [--dry-run] [--json]",
  remove: "usage: gh-md-editor focus remove '<id or link>' [--even-active] [--json]",
};
const FLAGS = {
  create: ['--again', '--dry-run', '--json'],
  change: ['--even-active', '--dry-run', '--json'],
  remove: ['--even-active', '--json'],
};
const DRAFT_HELP = `
  The draft is a JSON file; --file - reads it from stdin:
    {
      "title": "Take over the retry logic",
      "purpose": "Add backoff to the import job without help",
      "items": ["ex:python-errors/01-raise"],
      "concepts": [
        { "node": "<map id>", "title": "Exceptions", "why": "...", "items": ["ex:python-errors/01-raise"] },
        { "node": null, "title": "Idempotent writes", "why": "no exercise yet", "items": [] }
      ],
      "by": { "kind": "agent", "name": "my-agent" }
    }
  items      exercises in the order to do them. Find ids with: gh-md-editor focus select '<expression>'
  concepts   what the exercises teach. node is an id on the Map, or null when it is not there
  optional   by, query (the search that found the items), partOf (the id of another session)`;
const HELP = {
  create: `${USAGE.create}
  Saves a planned focus session and prints its link. It does not start it.
${DRAFT_HELP}
  --again    save it although an unfinished session has the same exercises
  --dry-run  check the draft and save nothing`,
  change: `${USAGE.change}
  Replaces only the fields that are in the file. null removes query or partOf.
  Put the updatedAt you read with focus show --json in the file too: the change is then refused
  when somebody edited the session since.
${DRAFT_HELP}
  --even-active  change the session although it is today's focus
  --dry-run      check the draft and save nothing`,
  remove: `${USAGE.remove}
  Deletes a planned focus session with its notes. The exercises and their results stay.
  --even-active  delete the session although it is today's focus`,
};

// ---------- the draft

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const FIELDS = ['title', 'purpose', 'items', 'concepts', 'by', 'query', 'partOf'];
const CONCEPT_FIELDS = ['node', 'title', 'why', 'items'];
const bad = (message) => fail(`${message}\nNothing was saved.`, 2);

function refuseUnknownFields(value, known, where) {
  const extra = Object.keys(value).find((key) => !known.includes(key));
  if (extra !== undefined) throw bad(`${where} has an unknown field "${extra}": use only ${known.join(', ')}`);
}

function checkIds(items, where) {
  if (!Array.isArray(items)) throw bad(`${where}: \`items\` must be a list of exercise ids`);
  const wrong = items.find((id) => typeof id !== 'string' || !id.startsWith('ex:'));
  if (wrong !== undefined) throw bad(`${where}: ${JSON.stringify(wrong)} is not an exercise id. An id looks like ex:<folder>/<name>; a Map topic goes in \`concepts\``);
  return [...new Set(items)];
}

async function readDraft(file, command) {
  let raw;
  try { raw = file === '-' ? await text(process.stdin) : await fs.readFile(file, 'utf8'); } catch (e) {
    throw bad(`the draft ${file} ${e.code === 'ENOENT' ? 'does not exist' : `cannot be read (${e.code ?? e.message})`}: check the path after --file`);
  }
  let draft;
  try { draft = JSON.parse(raw); } catch (e) { throw bad(`the draft is not valid JSON: ${e.message}`); }
  if (!isObject(draft)) throw bad('the draft must be one JSON object');
  refuseUnknownFields(draft, command === 'change' ? [...FIELDS, 'updatedAt'] : FIELDS, 'the draft');

  for (const field of ['title', 'purpose']) {
    const given = Object.hasOwn(draft, field);
    if (!given && command === 'change') continue;
    if (typeof draft[field] !== 'string' || !draft[field].trim()) throw bad(`the draft needs a \`${field}\`: ${field === 'title' ? 'a short name' : 'say which task this group is for'}`);
    draft[field] = draft[field].trim();
  }
  if (Object.hasOwn(draft, 'items')) draft.items = checkIds(draft.items, 'the draft');
  if (Object.hasOwn(draft, 'concepts')) {
    if (!Array.isArray(draft.concepts)) throw bad('`concepts` must be a list');
    draft.concepts = draft.concepts.map(readConcept);
  }
  return draft;
}

function readConcept(concept, n) {
  const where = `concept ${n + 1}`;
  if (!isObject(concept)) throw bad(`${where} must be {${CONCEPT_FIELDS.join(', ')}}`);
  refuseUnknownFields(concept, CONCEPT_FIELDS, where);
  if (concept.node === undefined) throw bad(`${where} has no \`node\`: give its id on the Map, or null when it is not there`);
  return { why: '', ...concept, items: checkIds(concept.items ?? [], where) };
}

// ---------- checks against what this host knows

// Returns warnings. An id that nothing has is refused, but only warned about when some data did not load.
async function checkKnown(draft, session, sessions) {
  const notes = [];
  if (draft.partOf != null && !Object.hasOwn(sessions, draft.partOf)) throw bad('`partOf` names no focus session on this host: see gh-md-editor focus list');
  const concepts = draft.concepts ?? [];
  const inQueue = new Set(session.items);
  for (const { title, items } of concepts) {
    const outside = items.find((id) => !inQueue.has(id));
    if (outside) throw bad(`concept "${title}" lists ${outside}, which is not in \`items\`: add it there too, or remove it from the concept`);
  }
  if (!draft.items?.length && !concepts.some((c) => c.node !== null)) return notes;

  const map = await loadMap();
  const graph = map.build(map.guesses);
  const exercisesLoaded = !map.missing.some((m) => ['home', 'hosts'].includes(m.source));
  const lost = (ids, what, loaded, fix) => {
    if (!ids.length) return;
    const list = ids.map((id) => `  ${id}`).join('\n');
    if (loaded) throw bad(`${ids.length === 1 ? `this ${what} does` : `these ${what}s do`} not exist:\n${list}\n${fix}`);
    notes.push(`not checked, because some data did not load:\n${list}`);
  };
  lost((draft.items ?? []).filter((id) => graph.node(id)?.kind !== 'exercise'), 'exercise', exercisesLoaded, "Find the right id with: gh-md-editor focus select '<expression>'");
  const nodes = concepts.map((c) => c.node).filter((node) => node !== null);
  const exercise = nodes.find((node) => String(node).startsWith('ex:'));
  if (exercise) throw bad(`${exercise} is an exercise, not a Map topic: put it in \`items\``);
  lost(nodes.filter((node) => !graph.node(node)), 'Map topic', !map.missing.length, "Find the right id with: gh-md-editor search '<words>', or use null for a topic that is not on the Map");
  return [...warnings(map), ...notes];
}

function refuseClosed(focus, session, evenActive, verb) {
  const state = stateIn(focus, session);
  if (state === 'finished') throw fail(`this session is finished, so it was not ${verb}. Reopen it on its page first, or create a new one.`, 1);
  if (state === 'active' && !evenActive) throw fail(`this session is today's focus, so it was not ${verb}. Ask its owner first, then add --even-active.`, 1);
}

function refuseSame(opened, items) {
  const key = (ids) => JSON.stringify([...ids].sort());
  const same = items.length && Object.values(opened.focus.sessions).find((s) => !s.endedAt && key(s.items) === key(items));
  if (same) throw fail(`an unfinished session already has these exercises: ${same.title}\nlink: ${linkOf(same.id, opened.address)}\nNothing was saved. Use that one, or add --again to save another.`, 1);
}

// ---------- saving

async function openForWriting() {
  const opened = await openFocus();
  if (!opened.server) throw fail('no server is running here, and this command needs one. Start it with: gh-md-editor up <folder>\nThen run this command again. Nothing was saved.', 1);
  return opened;
}

// `expect` is always sent: a server too old to know it refuses the change instead of saving it unchecked.
async function save(opened, change) {
  const [[id, expected] = []] = Object.entries(change.expect);
  try { return await patchServer(opened.server)('/api/focus', change); } catch (e) {
    if (e.status === undefined) throw fail(`the server did not answer: ${e.message}\nIt may or may not have saved this. Look with: gh-md-editor focus list`, 1);
    if (e.status === 400 && e.message.startsWith('the change must be')) throw fail('the running server is too old for this command. Restart it on this version with: gh-md-editor upgrade\nNothing was saved.', 1);
    if (e.status === 409 && id) {
      const now = await opened.get('/api/focus').catch(() => null);
      if (now && !Object.hasOwn(now.sessions, id)) throw fail('this session was deleted after you read it. Nothing was saved. See what is left with: gh-md-editor focus list', 1);
      if (now && now.sessions[id].updatedAt !== expected) throw fail(`this session changed after you read it. Nothing was saved.\nRead it again with: gh-md-editor focus show ${id} --json\nThen repeat your change on top of that.`, 1);
    }
    throw fail(`${e.message.replace(/^session [\w-]+: /, '')}\nNothing was saved.`, e.status === 400 ? 2 : 1);
  }
}

const gapsOf = (session) => {
  const inQueue = new Set(session.items);
  return (session.concepts ?? []).filter((c) => !c.items.some((id) => inQueue.has(id))).length;
};
function answer(opened, session, done, notes, dryRun) {
  return { done, saved: !dryRun, id: session.id, link: session.id && linkOf(session.id, opened.address), linkNote: session.id ? linkNote(opened) : null, title: session.title, exercises: session.items.length, conceptsWithoutExercise: gapsOf(session), warnings: notes };
}

async function create({ file, flags }) {
  const draft = await readDraft(file, 'create');
  const items = draft.items ?? [];
  if (!items.length && !draft.concepts?.length) throw bad('the draft has no `items` and no `concepts`: give at least one');
  const opened = await openForWriting();
  const session = { by: { kind: 'agent', name: 'agent' }, ...draft, items, source: { kind: 'custom', id: null } };
  const notes = await checkKnown(draft, session, opened.focus.sessions);
  if (!flags.has('--again')) refuseSame(opened, items);
  if (flags.has('--dry-run')) return answer(opened, { ...session, id: null }, 'would create', notes, true);
  const id = randomBytes(12).toString('hex');
  await save(opened, { sessions: { [id]: { id, ...session } }, expect: {} });
  return { ...answer(opened, { ...session, id }, 'created', notes, false), focusUnchanged: true };
}

async function change({ file, id, flags }) {
  const { updatedAt, ...draft } = await readDraft(file, 'change');
  if (!Object.keys(draft).length) throw bad('the draft has no field to change');
  const opened = await openForWriting();
  const had = await findSession(opened, id);
  refuseClosed(opened.focus, had, flags.has('--even-active'), 'changed');
  if (updatedAt !== undefined && updatedAt !== had.updatedAt) throw fail(`this session changed after you read it. Nothing was saved.\nRead it again with: gh-md-editor focus show ${id} --json\nThen repeat your change on top of that.`, 1);
  const session = { ...had, ...draft };
  if (!session.items.length && !session.concepts?.length) throw bad('this would leave no `items` and no `concepts`: keep at least one, or use focus remove');
  const notes = await checkKnown(draft, session, opened.focus.sessions);
  if (flags.has('--dry-run')) return answer(opened, session, 'would change', notes, true);
  await save(opened, { sessions: { [id]: draft }, expect: { [id]: had.updatedAt } });
  return answer(opened, session, 'changed', notes, false);
}

async function remove({ id, flags }) {
  const opened = await openForWriting();
  const had = await findSession(opened, id);
  refuseClosed(opened.focus, had, flags.has('--even-active'), 'removed');
  await save(opened, { sessions: { [id]: null }, expect: { [id]: had.updatedAt } });
  return { done: 'removed', saved: true, id, title: had.title, warnings: [] };
}

// ---------- the commands

function render(d) {
  const gaps = d.conceptsWithoutExercise;
  return [
    ...d.warnings,
    `${d.done}: ${d.title.replace(/\s+/g, ' ')}`,
    ...(d.link ? [`link: ${d.link}${d.linkNote ? ` (${d.linkNote})` : ''}`] : []),
    ...(d.done === 'removed' ? [] : [`${d.exercises} exercise${d.exercises === 1 ? '' : 's'}${gaps ? `, ${gaps} concept${gaps === 1 ? '' : 's'} without one` : ''}`]),
    ...(d.focusUnchanged ? ["today's focus is unchanged"] : []),
    ...(d.saved ? [] : ['dry run: nothing was saved']),
  ].join('\n');
}

function readArguments(command, argv) {
  const misuse = (message) => fail(`${message}\n${USAGE[command]}`, 2);
  const words = [];
  const flags = new Set();
  let file;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--file' && command !== 'remove') {
      file = argv[i += 1];
      if (file === undefined || (file.startsWith('-') && file !== '-')) throw misuse('--file needs a path, or - for stdin');
    } else if (FLAGS[command].includes(word)) flags.add(word);
    // Only the name of an option is repeated: its value may be a secret.
    else if (word.startsWith('-')) throw misuse(`unknown argument ${/^-+[\w-]*/.exec(word)[0]}`);
    else words.push(word);
  }
  if (command === 'create' && words.length) throw misuse('create takes only a draft, after --file');
  if (command !== 'create' && words.length !== 1) throw misuse('give one session id or link, in quotes');
  if (command !== 'remove' && file === undefined) throw misuse('give the draft with --file <draft.json>, or --file - for stdin');
  return { file, flags, id: command === 'create' ? null : idOf(words[0].trim()) };
}

// Exit 0 when done, 1 when it was refused or could not be saved, 2 for a mistake
// in the command or the draft, 3 when exercises are off.
export async function runWrite(command, argv) {
  if (argv.some((a) => a === '--help' || a === '-h')) { console.log(HELP[command]); return 0; }
  const json = argv.includes('--json');
  const print = json ? jsonOnStdout() : console.log;
  try {
    const data = await { create, change, remove }[command](readArguments(command, argv));
    print(json ? JSON.stringify(data, null, 2) : render(data));
    return 0;
  } catch (e) { console.error(e.message); return [2, 3].includes(e.code) ? e.code : 1; }
}
