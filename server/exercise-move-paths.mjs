// What in a set's files stops working when the set moves: a relative path that
// climbs out of it, or an import only the repo's own config can resolve. Also
// the lines that name its old place. Reads only, and guesses from the text: the
// move command shows file and line and lets the owner accept.
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { globalsReader } from './exercise-move-globals.mjs';
import { includingProject } from './lsp-ty-settings.mjs';
import { parseJsonc } from './user-settings.mjs';

const MAX_BYTES = 2 << 20;
const SKIP = /(^|\/)(node_modules|\.git|\.venv|venv|__pycache__|dist|build|target|\.cache)\//;
const CODE = /\.(m|c)?[jt]sx?$|\.(svelte|vue|css|scss|less)$/;
const TYPED = /\.(m|c)?[jt]sx?$|\.(svelte|vue)$/;
const DATA = /\.(json|jsonc|ya?ml|toml)$/;
const SHELL = /\.(sh|bash|zsh)$|(^|\/)(Makefile|justfile)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|@import\s+|@use\s+|\burl\(\s*)["']([^"'\n]+)["']/g;
const SOURCED = /(?:(?:^|[;&|]\s*|\s)(?:source|\.)\s+|#\s*shellcheck\s.*?\bsource=)["']?([^\s"';&|]+)/g;
const CLIMB = /(?:\.{1,2}\/)*\.\.(?:\/[\w@.+-]+)*\/?/g;
const DOT_CHAIN = /(["'])\.\.\1(?:\s*[,/]\s*(["'])\.\.\2)*/g;

const under = (abs, folder) => abs === folder || abs.startsWith(folder + path.sep);
const isFile = (abs) => fs.stat(abs).then((st) => st.isFile(), () => false);
const up = (dir, n) => path.resolve(dir, ...Array(n).fill('..'));

async function configAbove(dir, names, stop) {
  for (let at = dir; ; at = path.dirname(at)) {
    for (const n of names) if (existsSync(path.join(at, n))) return path.join(at, n);
    if (at === stop || at === path.dirname(at)) return null;
  }
}

// {paths, base} of a tsconfig with its `extends` followed.
async function compilerPaths(file, depth = 0) {
  let conf;
  try { conf = parseJsonc(await fs.readFile(file, 'utf8')); } catch { return { paths: [], base: null }; }
  let out = { paths: [], base: null };
  for (const parent of [conf?.extends ?? []].flat()) {
    if (depth > 5 || typeof parent !== 'string' || !parent.startsWith('.')) continue;
    const abs = path.resolve(path.dirname(file), parent);
    out = await compilerPaths(existsSync(abs) ? abs : `${abs}.json`, depth + 1);
  }
  const options = conf?.compilerOptions ?? {};
  if (options.paths) out.paths = Object.keys(options.paths);
  if (options.baseUrl) out.base = path.resolve(path.dirname(file), options.baseUrl);
  return out;
}

const matches = (pattern, name) => (pattern.includes('*') ? name.startsWith(pattern.split('*')[0]) && name.endsWith(pattern.split('*')[1]) : name === pattern);

// Node and TypeScript let a package import itself by name when it has `exports`.
async function ownNameProblem(name, dir, set, project) {
  const file = await configAbove(dir, ['package.json'], project);
  if (!file || under(file, set)) return null;
  let pkg;
  try { pkg = JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
  const own = pkg?.exports && typeof pkg.name === 'string' && (name === pkg.name || name.startsWith(`${pkg.name}/`));
  return own ? `imports ${name}, the repo's own package, which only resolves inside the repo` : null;
}

async function aliasProblem(name, dir, set, project) {
  if (name.startsWith('#')) {
    const pkg = await configAbove(dir, ['package.json'], project);
    return pkg && !under(pkg, set) ? `imports ${name}, which only ${pkg} defines` : null;
  }
  const config = await configAbove(dir, ['tsconfig.json', 'jsconfig.json'], project);
  if (config && !under(config, set)) {
    const { paths, base } = await compilerPaths(config);
    if (paths.some((p) => p !== '*' && matches(p, name))) return `imports ${name}, which only ${config} resolves`;
    if (base && ['', '.ts', '.tsx', '.js', '.mjs', '.svelte', '/index.ts', '/index.js'].some((end) => existsSync(path.join(base, name + end)))) return `imports ${name}, which only ${config} resolves`;
  }
  if (/^\$lib(\/|$)/.test(name)) {
    const kit = await configAbove(dir, ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.ts'], set);
    if (!kit) return `imports ${name}, which only the repo's Svelte config resolves`;
  }
  return null;
}

// `files` are walk entries ({abs, st}), `names` the ways the old place is written.
// → {refusals, notes, mentions}, each row {at: 'file:line', text}
export async function climbingPaths({ set, project, exercises, files, names }) {
  const [refusals, notes, mentions] = [[], [], []];
  const usedGlobals = globalsReader();
  for (const { abs, st } of files) {
    const rel = path.relative(set, abs);
    if (st.size > MAX_BYTES || SKIP.test(rel) || /\.(jsonl|log)$/.test(rel)) continue;
    const raw = await fs.readFile(abs);
    if (raw.includes(0)) continue;
    const text = raw.toString('utf8');
    const dir = path.dirname(abs);
    const [first] = rel.split(path.sep);
    const bases = [dir, ...(exercises.includes(first) ? [path.join(set, first)] : [])];
    const leaves = (ref, base = dir) => !under(path.resolve(base, ref), set);
    const shell = SHELL.test(rel) || /^#!.*\b(ba|z)?sh\b/.test(text);
    const markdown = /\.(md|mdx|markdown)$/.test(rel);
    if (TYPED.test(rel)) {
      const config = await configAbove(dir, ['tsconfig.json', 'jsconfig.json'], project);
      if (config && !under(config, set)) for (const { line, name, from } of await usedGlobals(abs, text, config)) {
        refusals.push({ at: `${rel}:${line}`, text: `uses ${name}, which only ${from} declares` });
      }
    }
    if (/\.pyi?$/.test(rel)) {
      const including = await includingProject(dir, project);
      if (including && !under(including, set)) refusals.push({ at: `${rel}:1`, text: `the ty setting src.include in ${including} makes lookups search files that stay behind` });
    }
    for (const [i, line] of text.split('\n').entries()) {
      const at = `${rel}:${i + 1}`;
      const found = new Set();
      if (names.some((n) => `${line}\n`.includes(n))) mentions.push({ at, text: line.trim().slice(0, 160) });
      if (CODE.test(rel)) for (const [, name] of line.matchAll(SPECIFIER)) {
        if (name.startsWith('.')) { if (leaves(name)) found.add(`imports ${name}, outside the set`); }
        else { const why = await ownNameProblem(name, dir, set, project) ?? await aliasProblem(name, dir, set, project); if (why) found.add(why); }
      }
      if (shell) for (const [, ref] of line.matchAll(SOURCED)) {
        if (ref.includes('..')) { if (bases.some((b) => leaves(ref, b))) found.add(`sources ${ref}, outside the set`); }
        else if (/^[\w@]|^\.\//.test(ref) && !bases.some((b) => existsSync(path.join(b, ref))) && await isFile(path.join(project, ref))) found.add(`sources ${ref} from the repo root, which stays behind`);
      }
      for (const [ref] of line.matchAll(CLIMB)) {
        const out = bases.filter((b) => leaves(ref, b));
        if (out.length === 0) continue;
        if (markdown) notes.push({ at, text: `the path ${ref} leaves the set` });
        else if (DATA.test(rel) ? leaves(ref) : /\w/.test(ref) && out.some((b) => existsSync(path.resolve(b, ref)))) found.add(`uses ${ref}, outside the set`);
      }
      if (!markdown) for (const [chain] of line.matchAll(DOT_CHAIN)) {
        const n = chain.match(/\.\./g).length;
        if (n > 1 && !under(up(dir, n), set)) found.add(`climbs ${n} folders up, out of the set`);
      }
      if (rel.endsWith('.py')) {
        for (const [, n] of line.matchAll(/\.parents\[(\d+)\]/g)) if (!under(up(dir, Number(n)), set)) found.add(`uses parents[${n}], outside the set`);
        for (const [chain] of line.matchAll(/(?:\.parent\b(?!s))+/g)) {
          const n = chain.split('.parent').length - 1;
          if (!under(up(dir, n - 1), set)) found.add(`climbs ${n} parents up, out of the set`);
        }
        const dots = /^\s*from\s+(\.+)/.exec(line)?.[1].length ?? 0;
        if (dots > 1 && !under(up(dir, dots - 1), set)) found.add('has a relative import that leaves the set');
      }
      for (const why of found) refusals.push({ at, text: why });
    }
  }
  return { refusals, notes, mentions };
}
