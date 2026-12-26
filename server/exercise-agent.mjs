// What `claude` is given about the repo of an exercise that lives outside it.
// Inside the repo Claude finds CLAUDE.md, rules, skills and memory by itself;
// from the exercise home it finds none of them. Skills come back with
// --add-dir, memory with the autoMemoryDirectory setting, and the instruction
// files as text appended to the system prompt. Claude can load those files
// itself for an added folder, but then asks about their imports once per exercise.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRoot, rootFileOf } from './exercise-place.mjs';
import { replaceFile, shellQuote } from './exercise-verdict-note.mjs';

const MAX_TEXT = 40_000; // characters, all files together
const MAX_IMPORT_DEPTH = 5;
const MAX_MEMORY_LINES = 200; // what Claude itself loads of MEMORY.md

const under = (abs, folder) => abs === folder || abs.startsWith(folder + path.sep);
const readText = (file) => fs.readFile(file, 'utf8').catch(() => null);
const isThere = (file) => fs.access(file).then(() => true, () => false);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const parseObject = (text) => {
  try { const v = JSON.parse(text); return isObject(v) ? v : null; } catch { return null; }
};

const claudeHome = () => path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));

// From the repo down to the project, both included.
function foldersBetween(repo, project) {
  const folders = [repo];
  if (!under(project, repo)) return folders;
  for (const part of path.relative(repo, project).split(path.sep).filter(Boolean)) folders.push(path.join(folders.at(-1), part));
  return folders;
}

// The folders above the repo that Claude walked through from inside it and does
// not reach from the exercise, top first. The filesystem root is never read.
function foldersAbove(repo, exercise) {
  const folders = [];
  for (let dir = path.dirname(repo); dir !== path.dirname(dir) && !under(exercise, dir); dir = path.dirname(dir)) folders.unshift(dir);
  return folders;
}

// The checkout a git worktree belongs to, when the worktree lies inside it.
async function checkoutAround(repo) {
  const main = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/]/.exec(await readText(path.join(repo, '.git')) ?? '')?.[1];
  return main && main !== repo && under(repo, main) ? main : null;
}

async function ruleFiles(folder) {
  const entries = await fs.readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((e) => !e.isDirectory() && e.name.endsWith('.md')).map((e) => path.join(e.parentPath ?? e.path, e.name)).sort();
}

// A rule for certain paths only is not loaded at the start inside the repo either.
const FRONTMATTER = /^---\r?\n(?:[^]*?\n)?---[ \t]*(?:\r?\n|$)/;
const hasPaths = (text) => /^---\r?\n(?:[^]*?\n)?paths\s*:[^]*?\n---/.test(text);

// `@file` as Claude reads it: not inside code.
function importsIn(text) {
  const plain = text.replace(/^(```|~~~)[^]*?^\1/gm, '').replace(/`[^`\n]*`/g, '');
  return [...plain.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)].map((m) => m[1].replaceAll('\\ ', ' ').replace(/#.*$/, '')).filter(Boolean);
}

// `sources` are the setting sources Claude starts with: CLAUDE.md and rules
// belong to `project`, CLAUDE.local.md to `local`. null means all of them.
async function instructionFiles(repo, folders, exercise, sources) {
  const reads = (source) => !sources || sources.includes(source);
  const found = [];
  const seen = new Set();
  const add = async (file, top, depth = 0, isRule = false) => {
    const real = await fs.realpath(file).catch(() => null);
    // A link or an import out of the repo would need the owner's approval in Claude.
    if (!real || seen.has(real) || !under(real, top)) return;
    const text = await readText(real);
    if (text === null || text.includes('\0') || (isRule && hasPaths(text))) return;
    seen.add(real);
    found.push({ file, text: (isRule ? text.replace(FRONTMATTER, '') : text).trim() });
    if (depth >= MAX_IMPORT_DEPTH) return;
    for (const name of importsIn(text)) {
      const target = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : path.resolve(path.dirname(real), name);
      await add(target, top, depth + 1);
    }
  };
  const above = foldersAbove(repo, exercise);
  const checkout = await checkoutAround(repo);
  // ~/.claude holds the user's own files, which Claude loads wherever it starts.
  const claudeFolder = (folder) => (path.join(folder, '.claude') === claudeHome() ? null : path.join(folder, '.claude'));
  for (const folder of [...above, ...folders]) {
    const top = under(folder, repo) ? repo : folder;
    // A worktree has its own copy of what its checkout has in git.
    const isCopied = checkout && top !== repo && under(folder, checkout);
    if (reads('project') && !isCopied) {
      await add(path.join(folder, 'CLAUDE.md'), top);
      const own = claudeFolder(folder);
      if (own) {
        await add(path.join(own, 'CLAUDE.md'), top);
        for (const rule of await ruleFiles(path.join(own, 'rules'))) await add(rule, top, 0, true);
      }
    }
    if (reads('local')) await add(path.join(folder, 'CLAUDE.local.md'), top);
  }
  // Claude reads AGENTS.md only when no folder on its way up has a CLAUDE file.
  if (reads('project') && !(await hasClaudeFile(folders.at(-1), claudeFolder))) {
    for (const folder of [...above, ...folders]) await add(path.join(folder, 'AGENTS.md'), under(folder, repo) ? repo : folder);
  }
  return found;
}

async function hasClaudeFile(start, claudeFolder) {
  for (let dir = start; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const own = claudeFolder(dir);
    const names = [path.join(dir, 'CLAUDE.md'), path.join(dir, 'CLAUDE.local.md'), ...(own ? [path.join(own, 'CLAUDE.md')] : [])];
    for (const name of names) if (await isThere(name)) return true;
  }
  return false;
}

function contextText(repo, project, files) {
  const parts = [`## The repo this exercise belongs to

The exercise is about code in the repo \`${repo}\`${project === repo ? '' : `, project folder \`${project}\``}. The exercise folder itself is outside that repo. Look there for the real code. The repo's own instructions follow; a relative path in them starts from the folder of its file.`];
  let left = MAX_TEXT;
  const cut = [];
  for (const { file, text } of files) {
    if (!text) continue;
    if (text.length > left) cut.push(file);
    if (left > 0) parts.push(`Contents of ${file}:\n\n${text.slice(0, left)}`);
    left = Math.max(0, left - text.length);
  }
  if (cut.length > 0) parts.push(`Too long to include in full. Read these files yourself when they matter:\n${cut.map((f) => `- ${f}`).join('\n')}`);
  return parts.join('\n\n');
}

// Where Claude keeps the memory of a chat started in `repo`.
async function memoryFolder(repo) {
  const projects = path.join(claudeHome(), 'projects');
  const name = repo.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return path.join(projects, name, 'memory');
  // Claude cuts a longer name and adds a hash of its own: only an existing one can be found.
  const known = (await fs.readdir(projects).catch(() => [])).filter((n) => n.startsWith(`${name.slice(0, 200)}-`));
  return known.length === 1 ? path.join(projects, known[0], 'memory') : null;
}

async function inGitRepo(folder) {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    if (await isThere(path.join(dir, '.git'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

// The folder a root file names: {repo: real path}, or {why} when an agent may
// not have it. The file travels with the exercise, so anyone can have written
// it: it must not open a folder such as /etc to an agent.
async function repoFolder(root, served) {
  if (!path.isAbsolute(root)) return { why: 'its repo is not a full path' };
  const repo = await fs.realpath(root).catch(() => null);
  if (!repo) return { why: 'its repo is not on this disk' };
  if (!(await fs.stat(repo).catch(() => null))?.isDirectory()) return { why: 'its repo is not a folder' };
  const home = await fs.realpath(os.homedir()).catch(() => os.homedir());
  const servedReal = await fs.realpath(served).catch(() => served);
  if ((repo !== home && under(repo, home)) || under(repo, servedReal) || await inGitRepo(repo)) return { repo };
  return { why: 'its repo is outside the home folder and the served folder, and is no git repo' };
}

// The repo context of an exercise, or null when there is nothing to add: no
// repo, one that may not be used, or an exercise that still lives inside it.
// `chat` is false for the grader. `command` starts Claude: its --setting-sources
// decides which files count. `served` is the folder this server serves.
export async function agentContext(place, { chat, command = '', served }) {
  if (!place) return null;
  // The reasons never quote the root file: its text could be anything.
  const without = (why) => { console.error(`exercises: no repo context for ${place.real}: ${why}`); return null; };
  if (!place.repo) {
    const unusable = await isThere(rootFileOf(place.real)) && !(await readRoot(place.real));
    return unusable ? without('its root file cannot be used') : null;
  }
  const { repo, why } = await repoFolder(place.repo, served);
  if (!repo) return without(why);
  if (under(place.real, repo)) return null;
  const project = await fs.realpath(place.project).catch(() => repo);
  const folders = foldersBetween(repo, project);
  const dirs = [repo];
  for (const folder of folders.slice(1)) {
    if (await isThere(path.join(folder, 'CLAUDE.md')) || await isThere(path.join(folder, '.claude'))) dirs.push(folder);
  }
  return { id: place.id, chat, repo, dirs, memory: await memoryFolder(repo), text: contextText(repo, project, await instructionFiles(repo, folders, place.real, settingSources(command))) };
}

// ---- The command -----------------------------------------------------------

// The words of a shell command up to its first operator, each with its place in
// the text. `value` is null when only the shell can know it.
function shellWords(command) {
  const words = [];
  const one = /(?:'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]|[^\s'"\\;|&<>()])+/y;
  for (let at = 0; ;) {
    at += /^[ \t]*/.exec(command.slice(at))[0].length;
    one.lastIndex = at;
    const raw = one.exec(command)?.[0];
    if (!raw) return words;
    const open = raw.replace(/'[^']*'|\\[^]/g, '');
    const value = /[$`]/.test(open) || /[*?[{]/.test(open.replace(/"[^"]*"/g, '')) ? null
      : raw.replace(/^~(?=\/)/, () => os.homedir()).replace(/'([^']*)'|"((?:\\[^]|[^"\\])*)"|\\([^])/g, (_, single, double, escaped) => single ?? double?.replace(/\\([$`"\\])/g, '$1') ?? escaped);
    words.push({ start: at, end: at + raw.length, value });
    at += raw.length;
  }
}

// The last value of a flag, as Claude takes it: {from, to, value} in word numbers.
function flagIn(values, flag) {
  let hit = null;
  values.forEach((word, i) => {
    if (word === flag) hit = { from: i, to: Math.min(i + 1, values.length - 1), value: values[i + 1] ?? null };
    else if (word?.startsWith(`${flag}=`)) hit = { from: i, to: i, value: word.slice(flag.length + 1) };
  });
  return hit;
}

const wordsOf = (command) => (Array.isArray(command) ? command.map(String) : shellWords(command).map((w) => w.value));

// What --setting-sources names, or null for all: no flag, or a value only the shell knows.
const sourcesIn = (values) => flagIn(values, '--setting-sources')?.value?.split(',').map((s) => s.trim()) ?? null;
const settingSources = (command) => sourcesIn(wordsOf(command));

async function readSettings(value, cwd) {
  if (value === null) return null;
  return parseObject(value) ?? parseObject(await readText(path.resolve(cwd, value)) ?? '');
}

// The settings to start Claude with, so that memory is the repo's: `null` when a
// folder of the user's own is already in force, `false` when the command has
// settings that cannot be read here and so cannot be merged.
async function memorySettings(context, values, own, cwd) {
  const given = own ? await readSettings(own.value, cwd) : {};
  if (!given) return false;
  if (given.autoMemoryDirectory) return null;
  const sources = sourcesIn(values);
  const reads = (source) => !sources || sources.includes(source);
  const user = reads('user') ? parseObject(await readText(path.join(claudeHome(), 'settings.json')) ?? '') : null;
  // Settings of the repo that Claude no longer finds from the exercise's folder.
  const local = reads('local') ? parseObject(await readText(path.join(context.repo, '.claude', 'settings.local.json')) ?? '') : null;
  if (!local?.autoMemoryDirectory && user?.autoMemoryDirectory) return null;
  const folder = local?.autoMemoryDirectory ?? context.memory;
  return folder ? { ...given, autoMemoryDirectory: folder } : false;
}

// `command` (a shell line or an argument list) that starts `claude` with the
// context. Returns {command, flags, text}: `flags` go right after `claude`, and
// `text` is for the system prompt or, for a grader, the prompt.
export async function withContext(command, context, { cacheHome, cwd, supported }) {
  const words = Array.isArray(command) ? null : shellWords(command);
  const values = words ? words.map((w) => w.value) : command.map(String);
  const flags = supported.has('--add-dir') ? context.dirs.map((dir) => `--add-dir=${dir}`) : [];
  const own = flagIn(values, '--settings');
  const settings = supported.has('--settings') ? await memorySettings(context, values, own, cwd) : false;
  if (settings === false && context.memory) {
    const memory = await readText(path.join(context.memory, 'MEMORY.md'));
    const text = memory?.trim() ? `${context.text}\n\nNotes from earlier chats in this repo, from ${path.join(context.memory, 'MEMORY.md')}:\n\n${memory.split('\n').slice(0, MAX_MEMORY_LINES).join('\n').trim()}` : context.text;
    return { command, flags, text };
  }
  if (!settings) return { command, flags, text: context.text };
  // A file, because settings can hold secrets that must not show in a process list.
  const file = contextFile(cacheHome, context, 'settings.json');
  await replaceFile(file, `${JSON.stringify(settings, null, 2)}\n`, 0o600);
  const flag = `--settings=${file}`;
  if (!own) return { command, flags: [...flags, flag], text: context.text };
  const merged = words ? command.slice(0, words[own.from].start) + shellQuote(flag) + command.slice(words[own.to].end)
    : command.toSpliced(own.from, own.to - own.from + 1, flag);
  return { command: merged, flags, text: context.text };
}

export const contextFile = (cacheHome, { id, chat }, name) => path.join(cacheHome, 'exercise-context', `${id}-${chat ? 'chat' : 'grader'}-${name}`);

// The grader started with the context: {command, promptText}. The text goes into
// the prompt when the command has a system prompt of its own.
export async function graderWithContext(command, context, options) {
  const start = await withContext(command, context, options);
  const isList = Array.isArray(start.command);
  const own = (isList ? start.command : [start.command]).some((a) => String(a).includes('--append-system-prompt'));
  const flags = [...start.flags];
  let promptText = start.text;
  if (!own && options.supported.has('--append-system-prompt-file')) {
    const file = contextFile(options.cacheHome, context, 'context.md');
    await replaceFile(file, `${start.text}\n`, 0o600);
    flags.push('--append-system-prompt-file', file);
    promptText = '';
  }
  const lead = isList ? '' : /^\s*claude/.exec(start.command)[0];
  return {
    command: isList ? [start.command[0], ...flags, ...start.command.slice(1)] : [lead, ...flags.map(shellQuote)].join(' ') + start.command.slice(lead.length),
    promptText,
  };
}

// Only `claude` itself is given the context; any other command stays as it is.
export const startsClaude = (command) => (Array.isArray(command) ? command[0] === 'claude' : /^\s*claude(\s|$)/.test(String(command)));
