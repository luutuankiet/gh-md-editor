// `gh-md-editor exercises show`: the text of one exercise, also of another host.
// This host's exercises are read from their folders, others from the copy the
// sync service stores, so the other host may be off. Nothing calls that host.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { collectBlueprint } from './exercise-blueprint.mjs';
import { topComment } from './exercise-entry.mjs';
import { ago } from './fleet-hosts.mjs';

const LIMIT_MS = 3_200; // for all requests together; the list of hosts uses its saved copy after 3 s
const MAX_SAVED = 50; // copies kept on this host, the last shown ones
const KEY_RE = /^([a-z0-9-]{1,40})~([a-f0-9]{16})$/;
const NAME_RE = /^[^/\s~]+\/[^/\s~]+$/;
const SHOWN = ['README.md', '.grade/task.md'];

export const showable = (ref) => KEY_RE.test(ref) || (NAME_RE.test(ref) && !ref.split('/').some((part) => /^\.+$/.test(part)));
const isSolution = (file) => /^\.grade\/solution/i.test(file);

const within = (promise, ms) => {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${LIMIT_MS / 1000} s`)), Math.max(ms, 0)); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

// The copies shown before, for when the service is away. One file per exercise
// and login, in the config folder, for this user only.
function savedCopies(configHome, c) {
  const folder = path.join(configHome, 'shown-exercises');
  const fileOf = (key) => path.join(folder, `${createHash('sha256').update(JSON.stringify([c.endpoint, c.username, c.password, key])).digest('hex')}.json`);
  // The oldest go first; a draft left by a stopped run is one of them.
  async function prune() {
    const files = await Promise.all((await fs.readdir(folder)).map(async (name) => {
      const file = path.join(folder, name);
      return { file, at: (await fs.stat(file).catch(() => null))?.mtimeMs ?? 0 };
    }));
    files.sort((a, b) => b.at - a.at);
    await Promise.all(files.slice(MAX_SAVED).map(({ file }) => fs.rm(file, { force: true })));
  }
  return {
    read: (key) => fs.readFile(fileOf(key), 'utf8').then(JSON.parse).then((s) => (Array.isArray(s?.copy?.files) ? s : null)).catch(() => null),
    drop: (key) => fs.rm(fileOf(key), { force: true }).catch(() => {}),
    async write(key, copy) {
      const file = fileOf(key);
      const draft = `${file}.${process.pid}`;
      await fs.mkdir(folder, { recursive: true, mode: 0o700 })
        .then(() => fs.chmod(folder, 0o700))
        .then(() => fs.writeFile(draft, JSON.stringify({ readAt: new Date().toISOString(), copy }), { mode: 0o600 }))
        .then(() => fs.rename(draft, file)).then(prune).catch(() => {});
    },
  };
}

function render(copy, { file, where, notes }) {
  const paths = copy.files.map((f) => f.path);
  if (file !== undefined) {
    const found = copy.files.find((f) => f.path === file);
    if (found) return { code: 0, out: found.text, err: notes.join('\n') };
    const left = copy.skipped.find((s) => s.path === file);
    const why = left ? `${file} is in the exercise, but its text was not stored (${left.reason})` : `no file ${file} in this exercise; it has: ${paths.join(', ') || 'no stored files'}`;
    return { code: 1, out: '', err: [why, ...notes].join('\n') };
  }
  const textOf = (name) => copy.files.find((f) => f.path === name)?.text;
  // As on the page: without a README, the instructions are the comment at the top of the entry file.
  const entry = copy.entry?.split(path.sep).join('/');
  const comment = paths.includes('README.md') || !entry ? '' : topComment(textOf(entry), entry);
  const shown = SHOWN.filter((name) => paths.includes(name)).map((name) => ({ title: name, text: textOf(name) }));
  if (comment) shown.unshift({ title: `${entry}, the comment at its top`, text: comment });
  const others = paths.filter((p) => !SHOWN.includes(p));
  const out = [`${copy.topic}/${copy.name}  ${copy.key}`, where, ...notes.map((n) => `note: ${n}`)];
  if (!comment && !paths.includes('README.md')) out.push(`note: no README.md${entry ? `, and no instructions at the top of ${entry}` : ' in this copy'}`);
  for (const s of shown) out.push('', `===== ${s.title} =====`, s.text.trimEnd());
  if (others.length > 0) out.push('', 'other files (print one with --file PATH):', ...others.map((p) => `  ${p}${isSolution(p) ? '  (solution)' : ''}`));
  if (copy.skipped.length > 0) out.push('', 'files without stored text:', ...copy.skipped.map((s) => `  ${s.path} (${s.reason})`));
  return { code: 0, out: out.join('\n'), err: '' };
}

// syncs: the sync modules of the open folders. → {code, out, err}; code 0 shown,
// 1 no such exercise, file or stored copy, or two with that name, 3 cannot tell.
export async function showExercise({ ref, file, syncs, configHome }) {
  const until = Date.now() + LIMIT_MS;
  const left = () => until - Date.now();
  const fail = (code, err) => ({ code, out: '', err });
  const c = await syncs[0].service.config();
  const on = c.enabled && !c.problem;
  const off = c.enabled ? `the sync settings are not complete (${c.problem})` : 'sync is off, so only this host was checked';
  const fleet = on ? within(syncs[0].fleetEvidence(), left()).catch((e) => ({ host: c.host, hosts: null, rows: null, mine: [], error: e.message })) : null;

  const own = new Map(); // id → item; two open folders can hold the same one
  for (const item of (await Promise.all(syncs.map((s) => s.snapshotItems()))).flat()) own.set(item.id, item);
  async function fromHere(item, notes = []) {
    const { files = [], skipped = [], gone } = await collectBlueprint(item.path, item.entry);
    if (gone) return fail(1, `the folder of ${c.host}~${item.id} is gone`);
    return render({ key: `${c.host}~${item.id}`, topic: item.topic, name: item.name, entry: item.entry, files, skipped }, { file, where: `on this host, in ${item.path}`, notes });
  }

  let [, host, id] = KEY_RE.exec(ref) ?? [];
  const notes = [];
  let down = null; // why the list did not load: then the service is not asked again
  if (!host) {
    const named = (i) => `${i.topic}/${i.name}` === ref;
    const f = await fleet;
    const here = [...own.values()].filter(named).map((item) => ({ key: `${c.host}~${item.id}`, text: `${c.host}~${item.id} (this host, ${item.path})`, item }));
    const rows = (f?.rows ?? []).filter((r) => named(r) && !own.has(r.host === c.host ? r.id : ''));
    const live = rows.filter((r) => !r.localDeleted);
    const unopened = here.length === 0 && (f?.mine ?? []).some(named) ? [{ text: 'this host, in a folder that is not open; run the command in that folder' }] : [];
    const there = (here.length + unopened.length + live.length > 0 ? live : rows).map((r) => ({ key: `${r.host}~${r.id}`, text: `${r.host}~${r.id}${r.localDeleted ? ' (deleted there)' : ''}` }));
    const found = [...here, ...unopened, ...there];
    const unsure = !on ? off : f?.error ? `could not read the sync service (${f.error}); ${f.rows ? `the list of other hosts was read ${ago(f.savedAt)}` : 'other hosts were not checked'}` : '';
    if (found.length === 0) return on && !f?.error ? fail(1, `no exercise is named ${ref} on any host`) : fail(c.enabled ? 3 : 1, `no exercise named ${ref} found: ${unsure}`);
    if (found.length > 1) return fail(1, [`${ref} is the name of ${found.length} exercises; give one of these as HOST~ID:`, ...found.map((x) => `  ${x.text}`), ...(unsure ? [`note: ${unsure}`] : [])].join('\n'));
    if (!found[0].key) return fail(1, `${ref} is on ${found[0].text}`);
    if (unsure) notes.push(unsure);
    down = f?.error ?? null;
    if (found[0].item) return fromHere(found[0].item, notes);
    [, host, id] = KEY_RE.exec(found[0].key) ?? [];
    if (!host) return fail(3, `${ref} is listed with an id this version cannot read: ${found[0].key}`);
  }
  if (host === c.host && own.has(id)) return fromHere(own.get(id));
  const key = `${host}~${id}`;
  if (!on) return fail(c.enabled ? 3 : 1, `cannot show ${key}: ${host === c.host ? 'it is not in an open folder of this host, and ' : ''}${off}`);

  const saved = savedCopies(configHome, c);
  let copy;
  try {
    if (down) throw new Error(down);
    copy = await within(syncs[0].storedCopy(host, id, Math.max(left(), 1)), left());
  } catch (e) {
    if (e.code !== 404) {
      const old = await saved.read(key);
      if (!old) return fail(3, `cannot show ${key}: could not read the sync service (${e.message}), and no copy of it is saved here`);
      return render({ ...old.copy, key }, { file, where: `from host ${host}, a copy saved here ${ago(old.readAt)}`, notes: [`could not read the sync service (${e.message}); this copy was read ${ago(old.readAt)}`] });
    }
    const f = await fleet;
    if (f.error) return fail(3, `the sync service has no exercise ${key}, and its list of hosts did not load (${f.error})`);
    if (f.rows.some((r) => r.host === host && r.id === id)) return fail(3, `${key} is in the list, but the sync service does not hand out its text; the service may be an older version`);
    await saved.drop(key);
    const hosts = (f.hosts ?? []).map((h) => h.host);
    if (host !== c.host && !hosts.includes(host)) return fail(1, `unknown host "${host}"; known hosts: ${[...new Set([c.host, ...hosts])].join(', ')}`);
    return fail(1, `no exercise ${id} on host ${host}`);
  }
  if (copy.files.length === 0) return fail(1, `${copy.topic}/${copy.name} (${key}) exists, but the sync service has no stored copy of its files; host ${host} may run an older version or has not sent them yet`);
  await saved.write(key, copy);
  if (copy.legacy) notes.push('only the README and the task are stored; the copy was sent by an older version');
  const f = await fleet;
  if (f.rows?.some((r) => r.host === host && r.id === id && r.localDeleted)) notes.push(`this exercise was deleted on host ${host}`);
  return render({ ...copy, key }, { file, where: `from host ${host}, ${copy.savedAt ? `stored ${ago(copy.savedAt)}` : 'stored at an unknown time'}`, notes });
}
