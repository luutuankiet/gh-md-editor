// How a chat about an exercise learns to record a verdict: the text it is given,
// the launcher that text names, and the flags that hand the text to `claude`.
// The command itself is verdict-cli.mjs; the route is in index.mjs.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const GRADING_LEAD = `## Later, if the learner continues this conversation

This part is not for the grading you are doing now. Finish that one exactly as described above, end it with its JSON line, and do not run the command below: the JSON line is what records it.`;

const CHAT_LEAD = `## This chat is about a coding exercise

The current folder is an exercise a learner is solving. \`.grade/task.md\` holds the challenge and the pass criteria. Coach with hints and questions; give the full solution only when they ask for it.`;

// The message rule matters: a backtick inside --message "..." would run as a command.
const BODY = `When the learner asks for a check in their own words ("check it again", "is it right now?", "grade it"):

1. Read their current files and run the real check again: \`.grade/check.py\` if there is one, and the run command in \`.grade/task.md\`. An earlier result never counts.
2. Judge the result against \`.grade/task.md\`, with the same care as a full grading.
3. Record it once, from this folder, with one of:
   {command} verdict pass --message "one or two sentences for the learner"
   {command} verdict retry --message "one or two sentences with one hint"
   Use no double quotes, backticks or dollar signs inside the message. Run it as a command of its own, with nothing before or after it, not even an echo of the exit code.
4. Then tell them the result in plain words. A recorded pass marks the exercise done, and the page celebrates by itself. Print no JSON line.

Do not record anything when they only ask a question or talk an idea through, when you have not run the check on the files as they are now, or when you wrote or edited the solution yourself. In that last case say plainly that it does not count as their pass, and offer to check again once they have written it themselves.

If the command fails, say that the result was not saved and that Check solution in the editor can record it.`;

const PLAIN_WORD = /^[\w@%+=:,./-]+$/;
export const shellQuote = (s) => (PLAIN_WORD.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

const note = (lead, launcher) => `${lead}\n\n${BODY.replaceAll('{command}', () => shellQuote(launcher))}\n`;
export const graderNote = (launcher) => note(GRADING_LEAD, launcher);
export const chatNote = (launcher) => note(CHAT_LEAD, launcher);

export async function replaceFile(file, text, mode) {
  const same = await fs.readFile(file, 'utf8').then((old) => old === text, () => false);
  if (same) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const fresh = `${file}.${process.pid}.${Date.now()}`;
  await fs.writeFile(fresh, text, { mode });
  await fs.rename(fresh, file);
}

// Where both files are, for a server whose cache folder is `cacheHome`.
export const verdictFiles = (cacheHome) => ({ launcher: path.join(cacheHome, 'bin', 'gh-md-editor'), noteFile: path.join(cacheHome, 'chat-note.md') });

// One fixed path that always starts the version that ran last, so a chat that
// outlives an upgrade still finds the command. `home` is GH_MD_EDITOR_HOME or empty.
export async function ensureLauncher({ cacheHome, home, script, node = process.execPath }) {
  const files = verdictFiles(cacheHome);
  const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  await replaceFile(files.launcher, [
    '#!/bin/sh',
    '# Written by gh-md-editor at every start. Do not edit.',
    home ? `export GH_MD_EDITOR_HOME=${quoted(path.resolve(home))}` : 'unset GH_MD_EDITOR_HOME',
    `node=${quoted(node)}`,
    '[ -x "$node" ] || node=node',
    `exec "$node" ${quoted(script)} "$@"`,
    '',
  ].join('\n'), 0o755);
  await replaceFile(files.noteFile, chatNote(files.launcher), 0o644);
  return files;
}

// Whether the grading that made this session already carried the text. A row from
// a chat says nothing: that chat may have had it from launch flags, which a
// resume without them loses.
export async function sessionKnowsVerdict(exAbs, sessionId) {
  const text = await fs.readFile(path.join(exAbs, '.grade', 'attempts.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').some((line) => {
    try {
      const row = JSON.parse(line);
      return row.session_id === sessionId && row.knowsVerdict === true && row.via !== 'chat';
    } catch { return false; }
  });
}

// `--append-system-prompt[-file]` in the help names two flags.
export function flagsIn(help) {
  const flags = new Set();
  for (const [, flag, more] of help.matchAll(/(--[a-zA-Z][\w-]*)(?:\[(-[\w-]+)\])?/g)) {
    flags.add(flag);
    if (more) flags.add(flag + more);
  }
  return flags;
}

let flagsRead = null;
// The flags the installed `claude` knows, read once. A failed read is tried again.
export function claudeFlags() {
  flagsRead ??= new Promise((done) => {
    execFile(process.env.SHELL || '/bin/sh', ['-lc', 'claude --help'], { timeout: 15000, maxBuffer: 4e6 }, (err, out) => {
      if (err) flagsRead = null;
      done(err ? new Set() : flagsIn(out));
    });
  });
  return flagsRead;
}

// Lets the verdict command run without a permission prompt. Claude still asks when
// anything is chained to it, which is why the text above wants it alone.
const ALLOW_VERDICT = true;

// `command` with the note's flags, or unchanged when they cannot be added. An
// unknown flag stops `claude`, so each one must be in `supported`. `flags` are more
// arguments for `claude`, already checked.
export function chatLaunchCommand(command, { launcher, noteFile, resume, knowsVerdict, supported, flags: more = [], allowVerdict = ALLOW_VERDICT }) {
  const [, lead, rest] = /^(\s*claude)(?=\s|$)([^]*)$/.exec(command) ?? [];
  if (lead === undefined) return command;
  const flags = more.map(shellQuote);
  // In one word: `--allowedTools a b` would swallow a prompt that follows it.
  if (allowVerdict && supported.has('--allowedTools') && PLAIN_WORD.test(launcher)) flags.push(shellQuote(`--allowedTools=Bash(${launcher} verdict *)`));
  const wanted = ['--append-system-prompt-file', ...(resume ? ['--system-prompt-snapshot'] : [])];
  if (!(resume && knowsVerdict) && !rest.includes('--append-system-prompt') && wanted.every((f) => supported.has(f))) {
    // Claude reuses the system prompt a session began with; off makes it read this one.
    if (resume) flags.push('--system-prompt-snapshot off');
    flags.push(`--append-system-prompt-file ${shellQuote(noteFile)}`);
  }
  return [lead, ...flags].join(' ') + rest;
}
