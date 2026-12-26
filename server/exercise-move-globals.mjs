// Names a repo declares for all its TypeScript files (`declare global`, or a
// declaration file without imports) and an exercise uses. They reach a file
// only through the repo's tsconfig, so a moved exercise loses them. So do
// members added to `Window` and modules from `declare module 'x'`. Reads only,
// and guesses from the text. Not found: a plain .ts script (no import, export
// or `declare`) whose top-level names are global, and members a module adds to
// another package's types.
import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { patternInside } from './lsp-ty-settings.mjs';
import { parseJsonc } from './user-settings.mjs';

const MAX_BYTES = 1 << 20;
const MAX_FILES = 20_000;
const SKIP_DIRS = new Set(['node_modules', 'venv', '__pycache__', 'dist', 'build', 'target', 'tmp']);
const TYPESCRIPT = /\.[cm]?tsx?$/;
const DECLARATIONS = /\.d\.[cm]?ts$/;
const SCRIPT = /\.[cm]?jsx?$/;
const DECLARED = /\b(?:function|const|let|var|class|enum|namespace|interface|type)\s+([A-Za-z_$][\w$]*)/;

const blank = (text) => text.replace(/[^\n]/g, ' ');
// Line numbers stay; template strings stay too, they can hold code.
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, blank);

// The text outside every pair of braces, one statement a line.
function outerText(code) {
  let depth = 0;
  let out = '';
  for (const char of code) {
    if (char === '}') { depth = Math.max(0, depth - 1); if (!depth) out += '\n'; } else if (char === '{') depth++;
    else if (!depth) out += char === ';' ? '\n' : char;
  }
  return out;
}

function blockAfter(code, from) {
  let depth = 1;
  let at = from;
  for (; at < code.length && depth; at++) depth += code[at] === '{' ? 1 : code[at] === '}' ? -1 : 0;
  return code.slice(from, at - 1);
}

const namesIn = (outer, mustDeclare) => outer.split('\n')
  .filter((line) => !mustDeclare || /^\s*declare\b/.test(line))
  .map((line) => DECLARED.exec(line)?.[1]).filter(Boolean);

// → [`window.name`] for each member an `interface Window` in the code adds.
function windowMembers(code) {
  const out = [];
  for (const m of code.matchAll(/\binterface\s+Window\b[^{]*\{/g)) {
    for (const line of outerText(blockAfter(code, m.index + m[0].length)).split('\n')) {
      const name = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\s*\??\s*[:(<]/.exec(line)?.[1];
      if (name) out.push(`window.${name}`);
    }
  }
  return out;
}

// Plain names, `window.name` for members of Window, `module:x` for modules.
export function globalsOf(text, declarationFile) {
  const code = codeOnly(text);
  const out = [];
  const add = (part, mustDeclare) => out.push(...namesIn(outerText(part), mustDeclare).filter((name) => name !== 'Window'), ...windowMembers(part));
  for (const m of code.matchAll(/\bdeclare\s+global\s*\{/g)) add(blockAfter(code, m.index + m[0].length), false);
  if (/^\s*(?:import|export)\b/m.test(outerText(code))) return out;
  add(code, !declarationFile);
  for (const m of code.matchAll(/\bdeclare\s+module\b/g)) {
    const name = /^\s*(['"])([^'"\n]+)\1/.exec(text.slice(m.index + m[0].length))?.[2];
    if (name) out.push(`module:${name}`);
  }
  return out;
}

// Where the code imports something from a module of that name; `*` in the name
// stands for any text. An import for its effect alone needs no types.
function importOf(name, text, code) {
  const [start, end] = name.split('*');
  const same = (ref) => (end === undefined ? ref === name : ref.length >= start.length + end.length && ref.startsWith(start) && ref.endsWith(end));
  for (const m of text.matchAll(/\b(?:from|import\s*\(|require\s*\()\s*(['"])([^'"\n]+)\1/g)) {
    if (code[m.index] === text[m.index] && same(m[2])) return m;
  }
  return null;
}

// → {include, exclude, files, js, references}, file patterns as absolute paths.
async function readConfig(file, depth = 0) {
  let conf;
  try { conf = parseJsonc(await fs.readFile(file, 'utf8')); } catch { return null; }
  if (!conf || typeof conf !== 'object') return null;
  const dir = path.dirname(file);
  const out = { js: path.basename(file).startsWith('jsconfig') };
  for (const parent of [conf.extends ?? []].flat()) {
    if (depth > 5 || typeof parent !== 'string' || !parent.startsWith('.')) continue;
    const abs = path.resolve(dir, parent);
    Object.assign(out, await readConfig(existsSync(abs) ? abs : `${abs}.json`, depth + 1));
  }
  for (const key of ['include', 'exclude', 'files']) {
    if (Array.isArray(conf[key])) out[key] = conf[key].map((p) => path.resolve(dir, String(p).replace('${configDir}', '.')));
  }
  const options = conf.compilerOptions ?? {};
  if (options.allowJs !== undefined || options.checkJs) out.js = Boolean(options.allowJs ?? options.checkJs);
  out.references = [conf.references ?? []].flat().map((r) => path.resolve(dir, String(r?.path ?? '.')));
  if (depth === 0 && !out.include && !out.files) out.include = [path.join(dir, '**/*')];
  return out;
}

const covers = (patterns, abs) => (patterns ?? []).some((p) => patternInside(p, abs.split(path.sep).filter(Boolean)).includes('**'));

function reads(config, abs) {
  if (SCRIPT.test(abs) && !config.js) return false;
  return Boolean(config.files?.includes(abs)) || (covers(config.include, abs) && !covers(config.exclude, abs));
}

async function typeScriptFiles(root) {
  const out = [];
  const dirs = [root];
  while (dirs.length && out.length < MAX_FILES) {
    const dir = dirs.pop();
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) dirs.push(path.join(dir, e.name));
      else if (e.isFile() && TYPESCRIPT.test(e.name)) out.push(path.join(dir, e.name));
    }
  }
  return out;
}

// One reader for a whole set: what a config's files declare is read once.
export function globalsReader() {
  const configs = new Map();
  const declared = new Map();

  async function configsAt(file) {
    if (!configs.has(file)) {
      const main = await readConfig(file);
      const linked = await Promise.all((main?.references ?? []).map((ref) => readConfig(ref.endsWith('.json') ? ref : path.join(ref, 'tsconfig.json'))));
      configs.set(file, [main, ...linked].filter(Boolean));
    }
    return configs.get(file);
  }

  async function declaredBy(file, config) {
    if (declared.has(config)) return declared.get(config);
    const names = new Map();
    for (const abs of await typeScriptFiles(path.dirname(file))) {
      if (!reads(config, abs)) continue;
      const st = await fs.stat(abs).catch(() => null);
      if (!st || st.size > MAX_BYTES) continue;
      const text = await fs.readFile(abs, 'utf8').catch(() => '');
      if (!DECLARATIONS.test(abs) && !text.includes('declare')) continue;
      for (const name of globalsOf(text, DECLARATIONS.test(abs))) if (!names.has(name)) names.set(name, abs);
    }
    declared.set(config, names);
    return names;
  }

  // → [{line, name, from}], the first use of each name `file` takes from the repo.
  return async function usedGlobals(abs, text, configFile) {
    const config = (await configsAt(configFile)).find((c) => reads(c, abs));
    if (!config) return [];
    const code = codeOnly(text);
    const out = [];
    const lineAt = (index) => code.slice(0, index).split('\n').length;
    const ownNames = new Set(globalsOf(text, false).concat(windowMembers(code)));
    for (const [name, from] of await declaredBy(configFile, config)) {
      if (/^(?:module:|window\.)/.test(name)) {
        if (ownNames.has(name)) continue;
        const [, kind, plain] = /^(module:|window\.)(.*)$/.exec(name);
        const use = kind === 'module:' ? importOf(plain, text, code)
          : new RegExp(`(?<![\\w$.])(?:window|globalThis|self)\\s*\\??\\.\\s*${plain.replaceAll('$', '\\$')}(?![\\w$])`).exec(code);
        if (use) out.push({ line: lineAt(use.index), name: kind === 'module:' ? `the module ${plain}` : name, from });
        continue;
      }
      if (!code.includes(name)) continue;
      const id = name.replaceAll('$', '\\$');
      const own = new RegExp(`\\b(?:function\\*?|const|let|var|class|enum|namespace|interface|type|import)\\s+${id}(?![\\w$])|\\b(?:import|const|let|var)\\s[^;=()]*[{,\\[]\\s*(?:[\\w$]+\\s*(?::|\\bas\\b)\\s*)?${id}\\s*[,}\\]]`);
      if (own.test(code)) continue;
      // Not a property, nor a key or a parameter with a type.
      const use = new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${id}(?![\\w$]|\\s*\\??:)`).exec(code);
      if (use) out.push({ line: lineAt(use.index), name: `the global ${name}`, from });
    }
    return out;
  };
}
