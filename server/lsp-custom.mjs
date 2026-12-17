// What the user adds to a language server's start: arguments, environment and
// settings, from one key of the user's own settings.json. The caller must never
// pass settings read from a project file: a cloned repo could then choose what
// a process on this machine is started with.
//
//   "gh-md-editor.languageServers": {
//     "ty": { "args": [], "env": { "NAME": "value" }, "settings": { "ty.configuration": {} } }
//   }
//
// A bad value is left out and named in `problems`; the rest still applies.

export const CUSTOM_KEY = 'gh-md-editor.languageServers';

const FIELDS = ['args', 'env', 'settings'];
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
// The editor talks to every server over stdin and stdout. These would move the
// server to another channel, and it would look hung.
const TRANSPORT = /^--?(stdio|node-ipc|socket|pipe|port|listen)(=|$)/;
const TAKES_VALUE = /^--?(socket|pipe|port|listen)$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasNul = (v) => v.includes('\0');

function readArgs(value, where, problems) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((a) => typeof a !== 'string' || hasNul(a))) {
    problems.push(`${where}.args is ignored: it must be a list of strings`);
    return [];
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    if (!TRANSPORT.test(value[i])) {
      out.push(value[i]);
      continue;
    }
    problems.push(`${where}.args: ${value[i].split('=')[0]} is ignored, the editor needs the server on stdin and stdout`);
    if (TAKES_VALUE.test(value[i]) && value[i + 1] !== undefined && !value[i + 1].startsWith('-')) i++;
  }
  return out;
}

function readEnv(value, where, problems) {
  if (value === undefined) return {};
  if (!isObj(value)) {
    problems.push(`${where}.env is ignored: it must be an object of names and values`);
    return {};
  }
  const out = {};
  for (const [name, v] of Object.entries(value)) {
    // Values can be secrets, so a message names the variable only.
    if (!name || /[=\0]/.test(name) || UNSAFE.has(name)) problems.push(`${where}.env: "${name}" is not a variable name`);
    else if ((typeof v !== 'string' && typeof v !== 'number') || hasNul(String(v))) problems.push(`${where}.env.${name} is ignored: it must be a string`);
    else out[name] = String(v);
  }
  return out;
}

// Settings use the names they have in settings.json, dotted or nested. A server
// that reads only initializationOptions has no sections, so any name goes.
function readSettings(value, where, spec, merge, problems) {
  if (value === undefined) return {};
  if (!isObj(value)) {
    problems.push(`${where}.settings is ignored: it must be an object`);
    return {};
  }
  let tree = {};
  for (const [key, v] of Object.entries(value)) {
    const parts = key.split('.');
    if (parts.some((p) => !p || UNSAFE.has(p))) {
      problems.push(`${where}.settings: "${key}" is not a setting name`);
    } else if (!spec.settingsAtInit && !spec.sections?.includes(parts[0])) {
      const allowed = (spec.sections ?? []).map((s) => `"${s}."`).join(' or ');
      problems.push(`${where}.settings: "${key}" is ignored, ${allowed ? `names must start with ${allowed}` : 'this server has no settings'}`);
    } else {
      tree = merge(tree, parts.reduceRight((inner, p) => ({ [p]: inner }), v));
    }
  }
  return tree;
}

// { servers: {kind: {args, env, settings}}, problems: [string] }
export function customServers(userSettings, kinds, merge) {
  const servers = {};
  const problems = [];
  if (userSettings._error) problems.push(`${CUSTOM_KEY} is ignored: ${userSettings._error}`);
  const all = userSettings[CUSTOM_KEY];
  if (all === undefined || all === null) return { servers, problems };
  if (!isObj(all)) {
    problems.push(`${CUSTOM_KEY} is ignored: it must be an object keyed by server, such as "ty"`);
    return { servers, problems };
  }
  for (const [kind, value] of Object.entries(all)) {
    if (!Object.hasOwn(kinds, kind)) {
      problems.push(`${CUSTOM_KEY}: no language server is called "${kind}". Known: ${Object.keys(kinds).join(', ')}`);
      continue;
    }
    if (!isObj(value)) {
      problems.push(`${kind} is ignored: it must be an object with args, env or settings`);
      continue;
    }
    for (const f of Object.keys(value)) if (!FIELDS.includes(f)) problems.push(`${kind}.${f} is ignored: only args, env and settings are read`);
    servers[kind] = {
      args: readArgs(value.args, kind, problems),
      env: readEnv(value.env, kind, problems),
      settings: readSettings(value.settings, kind, kinds[kind], merge, problems),
    };
  }
  return { servers, problems };
}

// What the panel shows for a running server: names only for the environment.
// `changed` means the file now says something the process was not started with.
export function customView(used, now) {
  const u = used ?? { args: [], env: {}, settings: {} };
  const n = now ?? { args: [], env: {}, settings: {} };
  const changed = JSON.stringify(u) !== JSON.stringify(n);
  const active = u.args.length > 0 || Object.keys(u.env).length > 0 || Object.keys(u.settings).length > 0;
  if (!active && !changed) return null;
  return { args: u.args, env: Object.keys(u.env), settings: Object.keys(u.settings).length > 0, active, changed };
}
