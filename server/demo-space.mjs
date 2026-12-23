// `gh-md-editor demo`: a practice space beside the real one. A second server
// process with its own config home and folder, so nothing in it can reach the
// person's settings, records, Map or sync.
//
// <cache home>/demo/.gmd-demo   marker: only a folder holding it is ever deleted
// <cache home>/demo/space       the folder served
// <cache home>/demo/home        the demo server's GH_MD_EDITOR_HOME
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEMO_MARKER, IS_DEMO, inDemoSpace } from './exercise-scan.mjs';
import { listServers } from './daemon.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDLE_MS = 2 * 60 * 60_000;
const GUIDE_FACTS = ['passed', 'mapped', 'up', 'queued', 'noted', 'listed', 'returned'];
const STOP_ROUTE = '/api/demo/stop';
// Everything else, sync, search and grader keys included, stays behind.
const KEEP_ENV = /^(PATH|HOME|SHELL|USER|LOGNAME|LANG|LC_\w+|TZ|TERM|COLORTERM|TMPDIR|NODE_OPTIONS)$/;

const cacheHome = () => process.env.GH_MD_EDITOR_HOME || path.join(os.homedir(), '.cache', 'gh-md-editor');
const configHome = () => (process.env.GH_MD_EDITOR_HOME
  ? path.join(process.env.GH_MD_EDITOR_HOME, 'config')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gh-md-editor'));
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const kind = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

function places() {
  const dir = path.join(cacheHome(), 'demo');
  const home = path.join(dir, 'home');
  return { dir, home, space: path.join(dir, 'space'), marker: path.join(dir, DEMO_MARKER), config: path.join(home, 'config'), state: path.join(dir, 'server.json') };
}

// Throws unless `dir` is absent or a real folder this command made.
function assertOurs({ dir, marker, home, space }) {
  if (!kind(dir)) return false;
  for (const p of [dir, home, space]) if (kind(p)?.isSymbolicLink()) throw new Error(`${p} is a link, so nothing was touched`);
  if (!kind(marker)?.isFile()) throw new Error(`${dir} has no ${DEMO_MARKER} file, so it is not a practice space and nothing was touched`);
  return true;
}

function build(p) {
  if (!assertOurs(p)) {
    fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(p.marker, 'Practice space of gh-md-editor. `gh-md-editor demo --remove` deletes this folder.\n');
  }
  if (!kind(p.space)) fs.cpSync(path.join(HERE, 'demo', 'space'), p.space, { recursive: true });
  fs.mkdirSync(p.config, { recursive: true, mode: 0o700 });
  // The learner's own map replaces the shipped one, so the Map shows only this.
  const map = path.join(p.config, 'roadmaps', 'skill-map.json');
  fs.mkdirSync(path.dirname(map), { recursive: true });
  if (!kind(map)) fs.copyFileSync(path.join(HERE, 'demo', 'skill-map.json'), map);
  // Written on every start: the package may have moved since the last one.
  fs.writeFileSync(path.join(p.config, 'settings.json'), JSON.stringify({
    'exercises.enabled': true,
    'exercises.graderCommand': [process.execPath, path.join(HERE, 'demo-check.mjs')],
  }, null, 2) + '\n');
}

const readState = (p) => { try { return JSON.parse(fs.readFileSync(p.state, 'utf8')); } catch { return null; } };
const dialHost = (host) => (host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') ? `[${host}]` : host);

// Only the demo server knows the id, so an answer proves which process it is.
// → 'ours' | 'gone' (nothing there, or another program); throws when unsure.
async function ask(state, method) {
  if (!state) return 'gone';
  try {
    const r = await fetch(`http://${dialHost(state.host)}:${state.port}${STOP_ROUTE}`, { method, headers: { 'x-demo-id': state.id }, signal: AbortSignal.timeout(4000) });
    return r.status === 200 && (await r.json().catch(() => null))?.demo === state.id ? 'ours' : 'gone';
  } catch (e) {
    if (e?.cause?.code === 'ECONNREFUSED') return 'gone';
    throw new Error(`the practice server on port ${state.port} does not answer, so nothing was touched (${e?.cause?.code ?? e.message}). End its process, then run this again. To find it: ps aux | grep demo/space ; to end it: kill -9 <its number>`);
  }
}

async function stop(p) {
  const state = readState(p);
  if ((await ask(state, 'POST')) !== 'ours') return;
  for (let i = 0; i < 50; i++) {
    if ((await ask(state, 'GET')) === 'gone') return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('the practice server did not stop, so nothing was touched');
}

const freePort = (host, wanted) => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', (e) => (wanted ? resolve(freePort(host, 0)) : reject(e)));
  probe.listen(wanted, host, () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

function parse(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['--remove', '--reset', '--help'].includes(a)) o[a.slice(2)] = true;
    else if (a === '-h') o.help = true;
    else if (a === '--host' || a === '--auth') {
      if (args[i + 1] === undefined) throw new Error(`${a} needs a value`);
      o[a.slice(2)] = args[++i];
    } else throw new Error(`unknown argument '${a}'`);
  }
  if (o.remove && o.reset) throw new Error('use --remove or --reset, not both');
  return o;
}

// Never more open than the real server: its host, and its token, are the defaults.
function openness(o) {
  const running = listServers();
  const owner = running.find((e) => String(e.port) === process.env.GMD_PORT);
  return { host: o.host ?? owner?.host ?? '127.0.0.1', auth: o.auth ?? owner?.auth ?? running.find((e) => e.auth)?.auth ?? null };
}

async function start(p, o) {
  const { host, auth } = openness(o);
  const before = readState(p);
  const address = (port) => `http://${dialHost(host)}:${port}/${auth ? `?token=${encodeURIComponent(auth)}` : ''}`;
  if (before && (await ask(before, 'GET')) === 'ours') {
    if (before.host === host && before.auth === auth) return address(before.port);
    await stop(p);
  }
  const state = { id: crypto.randomBytes(16).toString('hex'), host, auth, port: await freePort(host, before?.port ?? 0) };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => KEEP_ENV.test(k)));
  Object.assign(env, { GH_MD_EDITOR_HOME: p.home, GMD_DEMO_ID: state.id, GMD_DEMO_REAL_CONFIG: configHome() });
  fs.writeFileSync(p.state, JSON.stringify(state) + '\n', { mode: 0o600 });
  const logFile = path.join(p.dir, 'server.log');
  const log = fs.openSync(logFile, 'w', 0o600);
  const child = spawn(process.execPath, [path.join(HERE, 'index.mjs'), p.space, '--host', host, '--port', String(state.port), ...(auth ? ['--auth', auth] : [])],
    { cwd: p.space, env, detached: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  let exited = false;
  child.once('exit', () => { exited = true; });
  child.once('error', () => { exited = true; });
  child.unref();
  for (let i = 0; i < 100 && !exited; i++) {
    if ((await ask(state, 'GET')) === 'ours') return address(state.port);
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`the practice server did not start: ${logFile}`);
}

export async function runDemo(args) {
  try {
    const o = parse(args);
    if (o.help) {
      console.log('usage: gh-md-editor demo [--host <host>] [--auth <token>]   open a practice space, separate from your own');
      console.log('       gh-md-editor demo --reset                          start it over');
      console.log('       gh-md-editor demo --remove                         stop it and delete it');
      return 0;
    }
    if (IS_DEMO) throw new Error('this terminal is inside the practice space; run it from one of your own');
    if (kind('demo')?.isDirectory()) console.log('This folder has its own `demo` folder. To serve that one: gh-md-editor ./demo');
    const p = places();
    if (o.remove || o.reset) {
      if (assertOurs(p)) {
        await stop(p);
        assertOurs(p);
        fs.rmSync(p.dir, { recursive: true, force: true });
      }
      if (o.remove) { console.log('Practice space removed.'); return 0; }
    }
    build(p);
    console.log(`Practice space: ${await start(p, o)}`);
    console.log('Your own exercises, settings and Map are separate. `gh-md-editor demo --remove` deletes it.');
    return 0;
  } catch (e) {
    console.error(`gh-md-editor demo: ${e.message}`);
    return 1;
  }
}

// Called by the server before it reads anything. Null for an ordinary server.
export function demoServer(root) {
  const id = process.env.GMD_DEMO_ID;
  const realConfig = process.env.GMD_DEMO_REAL_CONFIG;
  delete process.env.GMD_DEMO_ID;
  delete process.env.GMD_DEMO_REAL_CONFIG;
  if (!id) return null;
  if (!IS_DEMO || !realConfig || real(configHome()) === real(realConfig) || !inDemoSpace(root)) {
    console.error('gh-md-editor: refusing to start a practice server on a config home or folder that is not its own.');
    process.exit(2);
  }
  return {
    // True when the request was the demo command's own.
    handle(req, res) {
      if (req.url !== STOP_ROUTE || req.headers['x-demo-id'] !== id) return false;
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ demo: id }), () => { if (req.method === 'POST') process.kill(process.pid, 'SIGTERM'); });
      return true;
    },
    // GET reads the guide's progress, POST changes it. Kept in this space only.
    walkthrough(change) {
      const file = path.join(configHome(), 'walkthrough.json');
      const dir = path.join(root, 'teaching-exercises', 'first-steps', '01-fill-the-gap');
      let kept = { version: 1, startedAt: null, closed: false, facts: {}, skipped: [] };
      try { kept = { ...kept, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* not started */ }
      const missing = !kind(path.join(dir, 'ex.md'));
      if (change) {
        const now = new Date().toISOString();
        if (change.restart === true) {
          // Only files that differ: a rewrite marks an open one as changed on disk.
          const same = (a, b) => { try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; } };
          fs.cpSync(path.join(HERE, 'demo', 'space'), root, { recursive: true, filter: (from, to) => fs.statSync(from).isDirectory() || !same(from, to) });
          kept = { version: 1, startedAt: now, closed: false, facts: {}, skipped: [] };
        }
        if (typeof change.closed === 'boolean') kept.closed = change.closed;
        for (const f of Array.isArray(change.facts) ? change.facts : []) if (GUIDE_FACTS.includes(f)) kept.facts[f] ??= now;
        for (const f of Array.isArray(change.skip) ? change.skip : []) if (GUIDE_FACTS.includes(f) && !kept.skipped.includes(f)) kept.skipped.push(f);
        if (change.answer === true && !missing) fs.writeFileSync(path.join(dir, 'ex.md'), 'A map shows where you are.\n');
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(kept, null, 2) + '\n');
        fs.renameSync(`${file}.tmp`, file);
      }
      let lines = [];
      try { lines = fs.readFileSync(path.join(dir, '.grade', 'attempts.jsonl'), 'utf8').split('\n'); } catch { /* none yet */ }
      // Line by line: a half-written last line must not hide the ones before it.
      const since = lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
        .filter((l) => l?.event === 'graded' && kept.startedAt && l.ts >= kept.startedAt);
      return {
        ...kept, missing: missing && !(change?.restart === true), exercise: 'teaching-exercises/first-steps/01-fill-the-gap',
        passed: since.some((l) => l.verdict === 'pass'), tries: since.filter((l) => l.verdict === 'retry').length,
      };
    },
    stopWhenIdle(server) {
      let last = Date.now();
      setInterval(() => server.getConnections((_e, open) => {
        if (open) last = Date.now();
        else if (Date.now() - last > IDLE_MS) process.kill(process.pid, 'SIGTERM');
      }), 60_000).unref();
    },
  };
}
