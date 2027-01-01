// Which file an exercise opens on, and the text its author wrote for the reader:
// the README, or without one the comment at the top of that file.
//
//   entryFile(exAbs, ents?)   → the file to open, relative to the folder, or null
//   entryIn(files)            → the same for a saved copy, [{path, text}]
//   topComment(text, name)    → its instructions as plain text, or '' without any
//   HEADINGS                  → a top comment is instructions only with one of these
//
// Only node built-ins and the lesson card reader, so another editor can copy it.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readLessonFile } from './exercise-lesson.mjs';

// In order: `entry` in .grade/lesson.json, the README's `Entrypoint: <path>`
// line, ex.*, the first visible file. `find` gives the path of a named file
// inside the folder, or null for one that is not there or is outside. An
// `entry` that is a link to a file outside the folder is not used either.
async function pick(names, lesson, readme, find) {
  const named = typeof lesson?.entry === 'string' && !path.isAbsolute(lesson.entry) ? await find(lesson.entry, true) : null;
  if (named) return named;
  const line = /^Entrypoint:\s*(.+?)\s*$/m.exec(readme)?.[1];
  const fromReadme = line ? await find(line) : null;
  if (fromReadme) return fromReadme;
  const ex = names.find((n) => /^ex\./.test(n));
  if (ex) return ex;
  const files = names.filter((n) => !n.startsWith('.')).sort();
  return files.find((n) => n !== 'README.md') ?? files[0] ?? null;
}

export async function entryFile(exAbs, ents) {
  exAbs = path.resolve(exAbs);
  ents ??= await fs.readdir(exAbs, { withFileTypes: true }).catch(() => []);
  const readme = await fs.readFile(path.join(exAbs, 'README.md'), 'utf8').catch(() => '');
  return pick(ents.filter((e) => e.isFile()).map((e) => e.name), await readLessonFile(exAbs), readme, async (rel, followLinks) => {
    const abs = path.resolve(exAbs, rel);
    if (!abs.startsWith(exAbs + path.sep) || !(await fs.stat(abs).catch(() => null))?.isFile()) return null;
    if (followLinks && !(await fs.realpath(abs)).startsWith((await fs.realpath(exAbs)) + path.sep)) return null;
    return path.relative(exAbs, abs);
  });
}

export async function entryIn(files) {
  const text = new Map(files.map((f) => [f.path, f.text]));
  let lesson = null;
  try { lesson = JSON.parse(text.get('.grade/lesson.json') ?? 'null'); } catch { /* not JSON: no entry */ }
  return pick([...text.keys()].filter((p) => !p.includes('/')), lesson, text.get('README.md') ?? '', (rel) => {
    const at = path.posix.normalize(rel);
    return text.has(at) ? at : null;
  });
}

// --- the comment -------------------------------------------------------------

const HASH = { line: /^\s*#+ ?/, blocks: [['{#', '#}']] };
const SLASH = { line: /^\s*\/\/+ ?/, blocks: [['/*', '*/']] };
const SQL = { line: /^\s*-- ?/, blocks: [['/*', '*/'], ['{#', '#}']] };
const MARKUP = { line: null, blocks: [['<!--', '-->'], ['{#', '#}']] };
const STYLES = {
  py: { ...HASH, blocks: [['"""', '"""'], ["'''", "'''"]], python: true },
  sh: { ...HASH, blocks: [], heredoc: true },
  sql: SQL, css: SLASH, html: MARKUP, md: { line: null, blocks: [['<!--', '-->']] },
  js: SLASH, tf: { line: /^\s*(?:#+|\/\/+) ?/, blocks: [['/*', '*/']] },
};
const SAME = { pyi: 'py', bash: 'sh', zsh: 'sh', ksh: 'sh', htm: 'html', svelte: 'html', vue: 'html', xml: 'html', markdown: 'md', hcl: 'tf', scss: 'css', less: 'css' };
for (const ext of 'mjs cjs jsx ts mts cts tsx java go rs c h cc cpp hpp cs kt swift scala php dart jsonc'.split(' ')) SAME[ext] = 'js';

// A file without a known ending: by its first line, else `#` lines (YAML, TOML,
// Dockerfile, Caddyfile, Makefile).
function styleOf(name, firstLine) {
  const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase();
  const known = STYLES[SAME[ext] ?? ext];
  if (known) return known;
  const shebang = /^#!.*?\b(python|bash|zsh|sh|node)/.exec(firstLine)?.[1];
  if (!shebang) return HASH;
  return STYLES[{ python: 'py', node: 'js' }[shebang] ?? 'sh'];
}

// Lines for a tool, not for a reader, that may sit above the comment.
const TOOL_LINE = /^\s*(?:#.*?coding[:=]|#\s*(?:syntax|escape|check)=|#\s*(?:yaml-language-server:|shellcheck\s|ruff:|mypy:|type:|noqa)|\/\/\s*@ts-|\/\/\/\s*<|%YAML|---\s*$|(['"])use strict\1;?\s*$)/;
// Each alone on its line. A top comment without any is ordinary code (`# imports`).
export const HEADINGS = ['Story', 'Goal', 'Read first', 'In your codebase'];
const HEADING = new RegExp(`^(?:${HEADINGS.join('|')})$`, 'm');

// Without the indentation all lines share (the first may sit right after the
// opening mark), trailing spaces and blank lines at either end.
function tidy(lines) {
  const first = lines[0].trimStart();
  const rest = lines.slice(1).map((l) => l.trimEnd());
  const indent = Math.min(...rest.filter(Boolean).map((l) => /^\s*/.exec(l)[0].length));
  return [first.trimEnd(), ...rest.map((l) => l.slice(indent))].join('\n').replace(/^\n+|\s+$/g, '');
}

// A block comment whose opening mark is at the start of `text` → {body, end}.
function blockAt(text, style) {
  if (style.heredoc) {
    const open = /^[ \t]*:[ \t]*<<(-?)[ \t]*(['"])([^'"\n]+)\2[^\n]*\n/.exec(text);
    if (!open) return null;
    const lines = text.slice(open[0].length).split('\n').map((l) => (open[1] ? l.replace(/^\t+/, '') : l));
    const stop = lines.indexOf(open[3]);
    if (stop < 0) return null;
    const end = text.split('\n').slice(0, stop + 2).join('\n').length;
    return { body: tidy(['', ...lines.slice(0, stop)]), end };
  }
  const prefix = style.python ? /^(?:[rRuU](?=["']))?/.exec(text)[0] : /^\s*/.exec(text)[0];
  const mark = style.blocks.find(([open]) => text.startsWith(open, prefix.length));
  if (!mark) return null;
  const from = prefix.length + mark[0].length;
  let stop = text.indexOf(mark[1], from);
  while (style.python && stop > 0 && /(?<!\\)(?:\\\\)*\\$/.test(text.slice(from, stop))) stop = text.indexOf(mark[1], stop + 1);
  if (stop < 0) return null;
  let body = text.slice(from, stop);
  if (style.python && !/r/i.test(prefix)) body = body.replace(/\\(\n|[\\'"])/g, (_, c) => (c === '\n' ? '' : c));
  if (mark[0] === '{#') body = body.replace(/^-|-$/g, '');
  let lines = body.split('\n');
  // The ` * ` in front of each line of a /** */ comment.
  if (mark[0] === '/*') {
    lines[0] = lines[0].replace(/^\*+/, '');
    if (lines.length > 1 && lines.slice(1).every((l) => !l.trim() || /^\s*\*/.test(l))) lines = lines.map((l, i) => (i ? l.replace(/^\s*\*+ ?/, '') : l));
  }
  return { body: tidy(lines), end: stop + mark[1].length };
}

// The comments above the first line of code are read in turn; the first with a
// heading is the instructions. A comment that never ends counts as none.
export function topComment(source, name) {
  let text = String(source ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const style = styleOf(path.basename(name), text.split('\n', 1)[0]);
  text = text.replace(/^#!.*\n?/, '');
  while (text) {
    const line = text.split('\n', 1)[0];
    const block = blockAt(text, style);
    if (block) {
      if (HEADING.test(block.body)) return block.body;
      text = text.slice(block.end).replace(/^[ \t;]*\n?/, '');
    } else if (!line.trim() || TOOL_LINE.test(line)) {
      text = text.slice(line.length + 1);
    } else if (style.python && /^# \/\/\/ \w/.test(line) && /\n# \/\/\/\s*(?:\n|$)/.test(text)) {
      text = text.replace(/^[\s\S]*?\n# \/\/\/\s*(?:\n|$)/, '');
    } else if (style.line?.test(line)) {
      const lines = text.split('\n');
      const stop = lines.findIndex((l) => !style.line.test(l) || (style.python && /^# \/\/\/ \w/.test(l)));
      const run = stop < 0 ? lines : lines.slice(0, stop);
      const body = tidy(['', ...run.map((l) => l.replace(style.line, ''))]);
      if (HEADING.test(body)) return body;
      text = lines.slice(run.length).join('\n');
    } else break;
  }
  return '';
}
