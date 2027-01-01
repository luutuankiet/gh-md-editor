// `gh-md-editor exercises ...`: the owner's commands for the exercise home.
// The work is in exercise-move.mjs; this file reads arguments and prints.
import { statSync } from 'node:fs';
import path from 'node:path';
import { folderForNew } from './exercise-place.mjs';
import { showable, showExercise } from './exercise-show.mjs';
import { applyMove, moveContext, moveRepoRoot, planMove, planUndo, resumeRun, setExerciseRoot, undoRun } from './exercise-move.mjs';
import { configHome, readSettings, syncModules } from './learner-cli.mjs';
import { listServers } from './daemon.mjs';

const COMMAND = 'gh-md-editor exercises';
const USAGE = `usage:
  ${COMMAND} move [--served DIR] [--only SET]... [--accept SET]... [--apply]
      shows what would move into the exercise home; --apply moves it
      --only SET    only this set (its name, or the end of its path)
      --accept SET  move it although its files point outside the set
  ${COMMAND} move --resume RUN        finishes a run that was stopped
  ${COMMAND} move --undo RUN [--apply]  shows, or does, the way back
  ${COMMAND} where --project DIR [--json]
      the folder for new exercises of that project
  ${COMMAND} root EXERCISE --project DIR
      says which project an exercise belongs to
  ${COMMAND} root --from OLD --to NEW [--apply]
      a repo was renamed: points its exercises at the new place
  ${COMMAND} free SET/NAME
      says if a name is free for a new exercise, on every synced host
      exit 0: free, 1: taken, 3: cannot tell
  ${COMMAND} show HOST~ID|SET/NAME [--file PATH]
      prints the instructions (the README, or without one the comment at the top
      of the entry file) and the task of an exercise on any synced host, which
      may be off, and lists its other files
      --file PATH  prints only this file, such as main.py or .grade/solution.py
      exit 0: shown, 1: not there, or two have that name, 3: cannot tell`;

const usage = (message) => Object.assign(new Error(message), { usage: true });

// Every flag is checked: a mistyped one must never turn into a real move.
function parse(argv, { values = [], lists = [], switches = [], words = 0 }) {
  const out = { words: [] };
  for (const name of lists) out[name] = [];
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^--([a-z]+)(?:=(.*))?$/s.exec(argv[i]) ?? [];
    if (!name) {
      if (argv[i].startsWith('-') || out.words.length === words) throw usage(`unexpected ${argv[i]}`);
      out.words.push(argv[i]);
    } else if (switches.includes(name) && inline === undefined) out[name] = true;
    else if (values.includes(name) || lists.includes(name)) {
      const value = inline ?? argv[++i];
      if (!value || (inline === undefined && value.startsWith('--'))) throw usage(`--${name} needs a value`);
      if (lists.includes(name)) out[name].push(value);
      else if (out[name] !== undefined) throw usage(`--${name} is given twice`);
      else out[name] = value;
    } else throw usage(`unknown option ${argv[i]}`);
  }
  return out;
}

const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
const quoted = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
const exercisesOf = (sets) => count(sets.reduce((n, s) => n + s.exercises.length, 0), 'exercise');

function printUnread(unread) {
  if (unread.length === 0) return;
  console.log('\nLinks that were not followed. Exercises behind them were not looked for, and nothing there is changed:');
  for (const { link, target } of unread) console.log(`  ${link} is a link to ${target}`);
  console.log('  To move exercises from there, put the real folder in place of the link, then run this again.');
}

function printPlan(plan) {
  const ready = plan.sets.filter((s) => !s.skip && s.refusals.length === 0);
  const refused = plan.sets.filter((s) => !s.skip && s.refusals.length > 0);
  const skipped = plan.sets.filter((s) => s.skip);
  const say = console.log;
  say(`Searched ${plan.served}. The exercise home is ${plan.home}.`);
  say(`${exercisesOf(plan.sets)} in ${count(plan.sets.length, 'set')}: ${ready.length} ready, ${refused.length} refused, ${skipped.length} skipped.`);
  if (plan.blockers.length > 0) {
    say('\nNothing can be moved yet:');
    for (const b of plan.blockers) say(`  - ${b}`);
  }
  if (plan.docker === 'silent') say('\nDocker does not answer, so containers that use a set are not seen.');
  if (!plan.seesOtherIdes) say('\nAn IDE started with another GH_MD_EDITOR_HOME cannot be seen on this system. Stop it before you move anything.');
  for (const project of [...new Set(ready.map((s) => s.project))]) {
    const rows = ready.filter((s) => s.project === project);
    say(`\n${project}: ${exercisesOf(rows)}`);
    for (const s of rows) {
      say(`  ${path.relative(project, s.from)} (${exercisesOf([s])})\n    -> ${s.to}`);
      for (const n of s.notes) say(`    note: ${n}`);
      for (const b of s.breaks) say(`    breaks: ${b}`);
    }
  }
  if (refused.length > 0) say('\nRefused, they stay where they are:');
  for (const s of refused) {
    say(`  ${s.from} (${exercisesOf([s])})`);
    for (const r of s.refusals) say(`    - ${r.text}`);
    if (s.refusals.every((r) => r.canAccept)) say(`    to move it anyway: --accept ${quoted(s.from)}`);
  }
  if (skipped.length > 0) say('\nSkipped, they stay where they are:');
  for (const s of skipped) say(`  ${s.from}: ${s.skip}`);
  if (plan.loose.length > 0) say('\nFiles that belong to no set, they stay where they are:');
  for (const f of plan.loose) say(`  ${f}`);
  printUnread(plan.unread);
  const mentions = ready.flatMap((s) => s.mentions.map((m) => `${path.join(s.from, m.at)}: ${m.text}`));
  if (mentions.length > 0) say('\nLines that name the old place. They are not changed:');
  for (const m of mentions) say(`  ${m}`);
  return ready;
}

function printResult(result, undo = false, undoing = false) {
  for (const m of result.moved) console.log(`moved ${m.from}\n   -> ${m.to}\n   backup: ${m.backup}`);
  for (const w of result.warnings) console.log(`note: ${w}`);
  for (const f of result.failed) console.error(`not moved: ${f.from}: ${f.reason}`);
  if (result.stopped) console.error(`stopped: ${result.stopped}\nThis set is not finished, and new folders or links may be left. Go on with: ${COMMAND} move --resume ${result.run}`);
  if (undoing && result.stopped) console.error(`Then take back the sets that are left: ${COMMAND} move --undo ${result.run} --apply`);
  if (undoing && !result.stopped && result.failed.length > 0) console.error(`These sets are still in the exercise home, and it keeps its folders and links. When the reason is gone, try again: ${COMMAND} move --undo ${result.run} --apply`);
  console.log(`${count(result.moved.length, 'set')} moved.`);
  if (result.moved.length > 0 && !undo && !result.stopped) console.log(`To take it back: ${COMMAND} move --undo ${result.run}`);
  return result.stopped || result.failed.length > 0 ? 1 : 0;
}

async function move(argv, ctx) {
  const args = parse(argv, { values: ['served', 'resume', 'undo'], lists: ['only', 'accept'], switches: ['apply'] });
  const selects = args.served !== undefined || args.only.length > 0 || args.accept.length > 0;
  if (args.resume !== undefined) {
    if (selects || args.undo !== undefined || args.apply) throw usage('--resume takes no other option');
    const result = await resumeRun(ctx, args.resume);
    if (result.moved.length === 0 && !result.stopped) {
      console.log(`Run ${args.resume} is already finished; nothing was changed.`);
      return 0;
    }
    return printResult(result, true);
  }
  if (args.undo !== undefined) {
    if (selects) throw usage('--undo takes only --apply');
    if (args.apply) return printResult(await undoRun(ctx, args.undo), true, true);
    const plan = await planUndo(ctx, args.undo);
    for (const b of plan.blockers) console.log(`Nothing can be moved yet: ${b}`);
    for (const s of plan.sets) {
      console.log(`${s.from}\n   -> ${s.to}`);
      for (const r of s.refusals) console.log(`    refused: ${r}`);
      for (const n of s.notes) console.log(`    note: ${n}`);
      for (const b of s.breaks) console.log(`    breaks: ${b}`);
      if (s.added.length > 0) console.log(`    made after the move, comes along: ${s.added.map((a) => a.name).join(', ')}`);
    }
    const ready = plan.sets.some((s) => s.refusals.length === 0);
    if (plan.sets.length === 0) console.log('Nothing to take back.');
    else console.log(`\nNothing was changed.${ready ? ` To do it: ${COMMAND} move --undo ${quoted(args.undo)} --apply` : ' No set can go back.'}`);
    return 0;
  }
  if (args.apply) {
    const result = await applyMove(ctx, args);
    if (!result.run) console.log('No set is ready to move.');
    const code = printResult(result);
    for (const s of result.stayed) console.log(`stays: ${s.from}: ${s.reason}`);
    printUnread(result.unread);
    return code;
  }
  const ready = printPlan(await planMove(ctx, args));
  console.log(`\nNothing was changed.${ready.length > 0 ? ' To move the ready sets, run the same command with --apply.' : ''}`);
  return 0;
}

async function where(argv, ctx) {
  const args = parse(argv, { values: ['project'], switches: ['json'] });
  if (!args.project) throw usage('--project is missing');
  const project = path.resolve(args.project);
  // A mistyped project would get a folder of its own in the home.
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${args.project} is not a folder`);
  const folder = await folderForNew({ project, settings: ctx.settings });
  console.log(args.json ? JSON.stringify({ folder }) : folder);
  return 0;
}

async function root(argv, ctx) {
  const args = parse(argv, { values: ['project', 'from', 'to'], switches: ['apply'], words: 1 });
  const [exercise] = args.words;
  if (exercise) {
    if (!args.project || args.from || args.to || args.apply) throw usage('an exercise takes --project DIR and nothing else');
    const done = await setExerciseRoot(ctx, exercise, args.project);
    console.log(`${done.exercise}\n   belongs to ${path.join(done.root.root, done.root.within)}`);
    if (done.was === 'moved by hand') console.log('   it was moved by hand and keeps its history');
    if (done.was === 'copy') console.log('   it is a copy of an exercise that is still there, so it gets its own history');
    for (const l of done.links) if (l.state === 'in the way') console.log(`   note: ${l.link} is in the way, so ${l.target} was not linked`);
    return 0;
  }
  if (!args.from || !args.to || args.project) throw usage('give an exercise and --project, or --from and --to');
  const rows = await moveRepoRoot(ctx, args.from, args.to, { apply: args.apply });
  for (const r of rows) console.log(`${r.exercise}\n   ${r.from} -> ${r.to}`);
  console.log(`${count(rows.length, 'exercise')} ${args.apply ? 'changed' : 'would change'}.${args.apply || rows.length === 0 ? '' : ' Nothing was changed; add --apply to do it.'}`);
  return 0;
}

// The exercise home, this folder, and the folders open in running servers.
function openFolders(settings) {
  const roots = [...new Set([process.cwd(), ...listServers().map((e) => e.root)])].filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory());
  return Promise.all(roots.map((dir) => syncModules(dir, settings)));
}

// Is a name free on every host? 0 free, 1 taken, 3 cannot tell.
async function free(argv, { settings }) {
  const args = parse(argv, { words: 1 });
  const [ref] = args.words;
  if (!/^[^/\s]+\/[^/\s]+$/.test(ref ?? '') || ref.split('/').some((part) => /^\.+$/.test(part))) throw usage('give one exercise name as SET/NAME, such as python-errors/01-raise');
  const open = await openFolders(settings);
  const [lists, fleet] = await Promise.all([
    Promise.all(open.map(async (m) => (await m.exercises.listAll('.', false, { withIgnored: true })).items)),
    open[0].sync.fleetEvidence(),
  ]);
  const named = (i) => `${i.topic}/${i.name}` === ref;
  const here = lists.flat().filter(named);
  const taken = new Map(); // host → deleted there; an exercise that is still there wins
  const add = (host, deleted) => taken.set(host, deleted && (taken.get(host) ?? true));
  for (const i of here) add('this host', i.missing === true);
  if ((fleet?.mine ?? []).some(named)) add('this host', false); // in a folder that is not open now
  for (const r of (fleet?.rows ?? []).filter(named)) add(r.host === fleet.host ? 'this host' : `host ${r.host}`, r.localDeleted);

  const problem = fleet ? fleet.error && `the sync service did not answer (${fleet.error})` : settings['sync.enabled'] === true && 'the sync settings are not complete';
  const only = fleet || problem ? '' : ' Sync is off, so only this host was checked.';
  if (taken.size > 0) {
    const places = [...taken].map(([host, deleted]) => `${host}${deleted ? ' (a deleted exercise, which can come back)' : ''}`);
    console.log(`taken: ${ref} is on ${places.join(' and ')}.${only}`);
    if (problem) console.log(`note: ${problem}; other hosts may have it too`);
    return 1;
  }
  if (problem) {
    console.log(`cannot tell: ${ref} is not on this host, but ${problem}.`);
    return 3;
  }
  console.log(`free: no exercise is named ${ref}${fleet ? ' on any host' : ''}.${only}`);
  return 0;
}

async function show(argv, { settings }) {
  const args = parse(argv, { values: ['file'], words: 1 });
  const [ref] = args.words;
  if (!showable(ref ?? '')) throw usage('give one exercise as HOST~ID or SET/NAME, such as python-errors/01-raise');
  const syncs = (await openFolders(settings)).map((m) => m.sync);
  const { code, out, err } = await showExercise({ ref, file: args.file, syncs, configHome: configHome() });
  if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  if (err) console.error(err);
  return code;
}

export async function runExercises([command, ...argv]) {
  const commands = { move, where, root, free, show };
  if (command === undefined || command === '--help' || command === '-h' || argv.includes('--help')) {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  try {
    if (!Object.hasOwn(commands, command)) throw usage(`unknown command ${command}`);
    const settings = await readSettings();
    // A setting that cannot be read could name another home.
    if (settings._error) throw new Error(`the settings file cannot be read: ${settings._error}`);
    return await commands[command](argv, moveContext({ settings, configHome: configHome() }));
  } catch (e) {
    console.error(e.usage ? `${e.message}\n${USAGE}` : e.message);
    if (e.usage) return 2;
    return ['free', 'show'].includes(command) ? 3 : 1; // for these, 1 is an answer
  }
}
