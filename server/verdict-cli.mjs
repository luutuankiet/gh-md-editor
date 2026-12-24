// `gh-md-editor verdict pass|retry --message "..."`: records the result of a check
// done in a chat, through a running server, so the page shows it at once.
// Exit 0: recorded, or a grading that records itself. 1: not saved. 2: wrong use.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { exerciseDirOf } from './exercises.mjs';
import { serversToAsk } from './learner-cli.mjs';

const USAGE = 'usage: gh-md-editor verdict pass|retry --message "..." [--exercise <folder>]';
const RESTART_WAIT = 5000;
const DONE = { pass: 'recorded: pass, the exercise is done', retry: 'recorded: retry' };

function parse(argv) {
  const [verdict, ...rest] = argv;
  if (!Object.hasOwn(DONE, verdict ?? '')) throw new Error('the verdict must be pass or retry');
  const out = { verdict, message: '', exercise: '' };
  for (let i = 0; i < rest.length; i++) {
    const [, name, inline] = /^--(message|exercise)(?:=([^]*))?$/.exec(rest[i]) ?? [];
    if (!name) throw new Error(`unexpected '${rest[i]}'; put the whole message in quotes`);
    out[name] = inline ?? rest[++i] ?? '';
  }
  if (!out.message.trim()) throw new Error('--message is empty');
  return out;
}

// null when the folder was deleted under a chat that still sits in it.
function workingFolder() {
  try { return process.cwd(); } catch { return null; }
}

function exerciseFolder(asked) {
  const here = workingFolder();
  const real = (dir) => { try { return realpathSync(dir); } catch { return dir; } };
  if (asked) return exerciseDirOf(real(path.resolve(here ?? '/', asked)));
  return (here && exerciseDirOf(real(here))) || exerciseDirOf(process.env.GMD_EXERCISE_DIR ?? '');
}

// → the server's answer, or null when this server cannot take a verdict.
async function post(server, body) {
  try {
    const res = await fetch(`${server.base}/api/exercises/verdict`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(server.auth ? { 'x-auth-token': server.auth } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const answer = await res.json().catch(() => null);
    // A version from before this command.
    if (res.status === 404 && (!answer?.error || answer.error === 'unknown endpoint')) return null;
    return res.ok && answer?.ok ? answer : { error: answer?.error ?? `the server answered ${res.status}` };
  } catch { return null; } // the reason could quote the token
}

export async function runVerdict(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  if (process.env.GMD_GRADING === '1') {
    console.log('not recorded: this grading is recorded from its final JSON line');
    return 0;
  }
  let args;
  try { args = parse(argv); } catch (e) {
    console.error(`not saved: ${e.message}\n${USAGE}`);
    return 2;
  }
  const folder = exerciseFolder(args.exercise);
  if (!folder) {
    console.error(`not saved: ${workingFolder() ? 'this is not an exercise; run it from the exercise folder' : 'the exercise folder is gone'}`);
    return 2;
  }
  const body = { path: folder, verdict: args.verdict, message: args.message, session_id: process.env.CLAUDE_CODE_SESSION_ID || null };
  const giveUp = Date.now() + RESTART_WAIT;
  for (;;) {
    for (const server of serversToAsk(folder).servers) {
      const answer = await post(server, body);
      if (!answer) continue;
      if (answer.error) {
        console.error(`not saved: ${answer.error}`);
        return 1;
      }
      console.log(answer.repeated ? `already recorded: ${args.verdict}` : DONE[args.verdict]);
      return 0;
    }
    if (Date.now() >= giveUp) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error('not saved: no gh-md-editor server is running here');
  return 1;
}
