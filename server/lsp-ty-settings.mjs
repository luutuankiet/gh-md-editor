// The Python settings of a project (ty.toml, or [tool.ty] and requires-python
// in pyproject.toml) for an exercise kept outside it. ty reads them itself by
// walking up from a file inside the project; from elsewhere it cannot, so they
// are sent with its other settings.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const holds = (folder, abs) => abs === folder || abs.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

const TOKEN = /\s+|#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|[[\]{},=.]|[^\s#"'[\]{},=.]+(?:\.\d[^\s#"'[\]{},=]*)?/y;

function unquote(token) {
  if (/^("""|''')/.test(token)) return token.slice(3, -3).replace(/^\n/, '');
  if (token[0] === "'") return token.slice(1, -1);
  try { return JSON.parse(token); } catch { return token.slice(1, -1); }
}
const quoted = (token) => token[0] === '"' || token[0] === "'";

// TOML, as far as these files use it: tables, arrays of tables, dotted keys,
// strings, arrays, inline tables, booleans and numbers. Dates stay text.
// Throws on anything it cannot follow.
export function parseToml(text) {
  const tokens = [];
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.length;) {
    const from = TOKEN.lastIndex;
    const found = TOKEN.exec(text);
    if (!found) throw new Error(`cannot read the TOML at offset ${from}`);
    if (!/^[\s#]/.test(found[0])) tokens.push(found[0]);
  }
  let at = 0;
  const take = (wanted) => {
    if (at >= tokens.length || (wanted && tokens[at] !== wanted)) throw new Error(`expected ${wanted ?? 'more'} in the TOML`);
    return tokens[at++];
  };
  const keys = () => {
    const out = [];
    do {
      if (out.length) take('.');
      const token = take();
      out.push(...(quoted(token) ? [unquote(token)] : token.split('.')));
    } while (tokens[at] === '.');
    return out;
  };
  const step = (node, key) => {
    const next = Object.hasOwn(node, key) ? node[key] : (node[key] = Object.create(null));
    return Array.isArray(next) ? next.at(-1) : next;
  };
  const assign = (table) => {
    const names = keys();
    take('=');
    names.slice(0, -1).reduce(step, table)[names.at(-1)] = value();
  };
  function value() {
    const token = take();
    if (token === '[' || token === '{') {
      const close = token === '[' ? ']' : '}';
      const out = token === '[' ? [] : Object.create(null);
      while (tokens[at] !== close) {
        if (token === '[') out.push(value()); else assign(out);
        if (tokens[at] !== close) take(',');
      }
      at++;
      return out;
    }
    if (quoted(token)) return unquote(token);
    if (token === 'true' || token === 'false') return token === 'true';
    const number = Number(token.replaceAll('_', ''));
    return Number.isNaN(number) ? token : number;
  }

  const root = Object.create(null);
  let table = root;
  while (at < tokens.length) {
    if (tokens[at] !== '[') { assign(table); continue; }
    take('[');
    const many = tokens[at] === '[';
    if (many) take('[');
    const names = keys();
    take(']');
    if (many) {
      take(']');
      const parent = names.slice(0, -1).reduce(step, root);
      (parent[names.at(-1)] ??= []).push(table = Object.create(null));
    } else table = names.reduce(step, root);
  }
  return root;
}

const readToml = async (file) => {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  try { return parseToml(text); } catch { return null; }
};

// The lowest version requires-python allows, as ty reads it.
export function lowestPython(requires) {
  const lows = [...String(requires ?? '').matchAll(/(?:>=|~=|===?|>)\s*(\d+)(?:\.(\d+))?/g)].map((m) => [Number(m[1]), Number(m[2] ?? 0)]);
  if (!lows.length) return null;
  return lows.sort((a, b) => b[0] - a[0] || b[1] - a[1])[0].join('.');
}

// ty's own search: the nearest folder with a ty.toml or a [tool.ty] table,
// else the nearest pyproject.toml.
async function projectOf(folders) {
  let plain = null;
  for (const dir of folders) {
    const pyproject = await readToml(path.join(dir, 'pyproject.toml'));
    const own = await readToml(path.join(dir, 'ty.toml'));
    const found = { dir, options: own ?? pyproject?.tool?.ty ?? {}, requires: pyproject?.project?.['requires-python'] };
    if (own || pyproject?.tool?.ty) return found;
    if (pyproject) plain ??= found;
  }
  return plain;
}

const PATHS = ['python', 'typeshed'];
const PATH_LISTS = ['root', 'extra-paths'];

// What ty would take from the project, as its `configuration` setting, or null
// when it finds the same by itself. `near` are the exercise and the folders that
// moved with it, `far` those above them inside the project.
// File patterns (src, overrides) name the project's own files, so they stay out.
export async function projectTySettings(near, far) {
  const project = await projectOf([...near, ...far]);
  if (!project || holds(project.dir, near[0])) return null;
  const { rules, analysis, environment = {} } = project.options;
  const resolve = (p) => (path.isAbsolute(p) || p.startsWith('~') ? p : path.join(project.dir, p));
  const env = { ...environment };
  for (const key of PATHS) if (typeof env[key] === 'string') env[key] = resolve(env[key]);
  for (const key of PATH_LISTS) if (Array.isArray(env[key])) env[key] = env[key].map(resolve);
  const version = env['python-version'] ?? lowestPython(project.requires);
  if (version) env['python-version'] = String(version);
  const out = { ...(rules && { rules }), ...(analysis && { analysis }), ...(Object.keys(env).length && { environment: env }) };
  return Object.keys(out).length ? JSON.parse(JSON.stringify(out)) : null;
}
