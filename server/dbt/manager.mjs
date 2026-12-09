// dbt engine manager: detects the dbt install, runs deps, owns the long-lived dbt-core python bridge,
// and serves /api/dbt/*. Nothing here runs until the user starts dbt for the workspace.
// Launch settings live outside the workspace (per-workspace file under the editor's config home), so a
// cloned repo cannot choose what command the editor runs.
import { spawn, execFile } from 'node:child_process';
import { startFusion } from './fusion.mjs';
import { sqlFunctions } from './functions.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseDotenv, shellWords, buildRedactor } from './env.mjs';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.py');
const LAUNCH_KEYS = ['launchPrefix', 'pythonPath', 'dbtPath', 'profilesDir', 'target', 'profile', 'envFile', 'loadEnv', 'env', 'targetPath', 'autoStart', 'deferStatePath', 'liveCompile', 'previewLimit', 'previewMaxGb'];
const SCRUB = ['PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'PYTHONSTARTUP'];
const LOG_CAP = 2 * 1024 * 1024;

const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };

// pre: the workspace as the browser names its files (relative to the served root, or absolute outside it;
// '' when the workspace is the served root). Paths arrive and leave in that shape; the engine sees
// workspace-relative ones.
export function createDbtManager({ root, configHome, pre = '' }) {
  const ws = (() => { try { return fs.realpathSync(root); } catch { return root; } })();
  const storeFile = path.join(configHome, 'dbt', crypto.createHash('sha256').update(ws).digest('hex').slice(0, 16) + '.json');
  let st = { state: 'off', error: null, engine: null, detect: null, ready: null, startedAt: 0, readyMs: null, argv: null, needsDeps: false, envKeys: [], envFileKeys: 0, adc: null };
  let fus = null; // Fusion engine (server/dbt/fusion.mjs) when the dbt binary is Fusion
  // Node's own mux client for HTTP language requests: dbt lsp answers null for hover and definition on a file
  // it has not been sent didOpen for, so each file is opened (from disk) before its first request.
  let fusDocs = null; // { cl, ver: Map<uri, version> }
  async function fusionOpen(rel) {
    if (!fusDocs || fusDocs.eng !== fus) fusDocs = { eng: fus, cl: fus.attach(() => {}), ver: new Map() };
    const uri = fus.uri(rel);
    if (fusDocs.ver.has(uri)) return uri;
    const text = await fs.promises.readFile(path.join(ws, rel), 'utf8');
    fusDocs.ver.set(uri, 1);
    fusDocs.cl.handle({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: /\.ya?ml$/.test(rel) ? 'yaml' : 'sql', version: 1, text } } });
    return uri;
  }
  let child = null, pending = new Map(), nextId = 1, redact = (s) => String(s);
  let log = [], logBytes = 0, depsChild = null, startPromise = null;

  function pushLog(text) {
    for (const line of String(text).replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
      if (!line) continue;
      const l = redact(line);
      log.push(l); logBytes += l.length + 1;
      while (logBytes > LOG_CAP && log.length) logBytes -= log.shift().length + 1;
    }
  }

  async function readStore() { try { return JSON.parse(await fsp.readFile(storeFile, 'utf8')); } catch { return {}; } }
  async function writeStore(patch) {
    const cur = await readStore();
    for (const k of LAUNCH_KEYS) if (k in patch) { if (patch[k] === null || patch[k] === '') delete cur[k]; else cur[k] = patch[k]; }
    await fsp.mkdir(path.dirname(storeFile), { recursive: true });
    await fsp.writeFile(storeFile, JSON.stringify(cur, null, 2), { mode: 0o600 });
    return cur;
  }
  // Launch keys found in the workspace's own .vscode/settings.json are ignored; Info lists them.
  async function ignoredWorkspaceKeys() {
    try {
      const raw = await fsp.readFile(path.join(ws, '.vscode', 'settings.json'), 'utf8');
      const out = [];
      for (const k of LAUNCH_KEYS) if (new RegExp('"(gh-md-editor\\.)?dbt\\.' + k + '"').test(raw)) out.push('dbt.' + k);
      return out;
    } catch { return []; }
  }

  const present = () => exists(path.join(ws, 'dbt_project.yml'));
  function needsDeps() {
    if (!exists(path.join(ws, 'packages.yml')) && !exists(path.join(ws, 'dependencies.yml'))) return false;
    try { return fs.readdirSync(path.join(ws, 'dbt_packages')).length === 0; } catch { return true; }
  }

  // Whether a dbt executable resolves without running it: dbtPath, next to the venv python, or on PATH.
  // A launch prefix (uv run, gcpx ...) can supply dbt itself, so it counts as found.
  const onPath = (cmd) => cmd.includes('/') ? exists(path.resolve(ws, cmd)) : String(process.env.PATH || '').split(path.delimiter).some((d) => d && exists(path.join(d, cmd)));
  function dbtMissing(s) {
    try { if (shellWords(s.launchPrefix || '').length) return false; } catch { return false; }
    return !onPath(resolveDbt(s, resolvePython(s)));
  }
  const MISSING = 'dbt not found: no .venv or venv with dbt in this project, and no dbt on PATH. Set "dbt executable" or "Python" in the dbt launch settings, or a launch prefix such as "uv run" for a uv or Makefile project.';

  function resolvePython(s) {
    const tries = [s.pythonPath, path.join(ws, '.venv', 'bin', 'python'), path.join(ws, 'venv', 'bin', 'python')].filter(Boolean);
    for (const p of tries) if (exists(p)) return p;
    return null;
  }
  function resolveDbt(s, python) {
    if (s.dbtPath) return s.dbtPath;
    if (python) { const d = path.join(path.dirname(python), 'dbt'); if (exists(d)) return d; }
    return 'dbt';
  }

  async function buildEnv(s) {
    const base = { ...process.env };
    for (const k of SCRUB) delete base[k];
    let fileEnv = {};
    const envFile = s.envFile ? path.resolve(ws, s.envFile) : path.join(ws, '.env');
    if (s.loadEnv !== false && exists(envFile)) {
      try { fileEnv = parseDotenv(await fsp.readFile(envFile, 'utf8')); } catch {}
    }
    const over = s.env && typeof s.env === 'object' ? s.env : {};
    redact = buildRedactor(fileEnv, over, process.env);
    const env = { ...base, ...fileEnv, ...over, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', DBT_SEND_ANONYMOUS_USAGE_STATS: 'false' };
    st.envKeys = Object.keys({ ...fileEnv, ...over }).sort();
    st.envFileKeys = Object.keys(fileEnv).length;
    st.envFile = s.loadEnv === false ? null : (exists(envFile) ? path.relative(ws, envFile) || envFile : null);
    return env;
  }

  // Google application default credentials: where BigQuery's oauth method will look.
  function adcInfo(env, prefix) {
    const p = env.GOOGLE_APPLICATION_CREDENTIALS;
    if (p) return { source: 'GOOGLE_APPLICATION_CREDENTIALS', path: p, found: exists(path.resolve(ws, p)) };
    const dflt = path.join(env.CLOUDSDK_CONFIG || path.join(os.homedir(), '.config', 'gcloud'), 'application_default_credentials.json');
    if (exists(dflt)) return { source: 'gcloud application-default login', path: dflt, found: true };
    return { source: prefix.length ? 'launch prefix (not checked)' : 'none found', path: null, found: false };
  }

  function run(argv, env, signal, onLine) {
    return new Promise((resolve, reject) => {
      let p;
      try { p = spawn(argv[0], argv.slice(1), { cwd: ws, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
      catch (e) { return reject(e); }
      let out = '';
      const feed = (b) => { const t = b.toString(); out += t; if (out.length > 65536) out = out.slice(-65536); onLine?.(t); };
      p.stdout.on('data', feed); p.stderr.on('data', feed);
      const kill = () => killGroup(p);
      signal?.addEventListener('abort', kill, { once: true });
      p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error(argv[0] + ': command not found on PATH; aliases and shell functions are not supported') : e));
      p.on('close', (code, sig) => { signal?.removeEventListener('abort', kill); resolve({ code, sig, out, child: p }); });
      if (onLine === undefined) {} else depsChild = p;
    });
  }

  function killGroup(p, grace = 1500) {
    if (!p || p.exitCode !== null || p.signalCode !== null) return;
    try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} }
    const t = setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, grace);
    t.unref?.();
  }

  async function detect(s, env, prefix, signal) {
    const python = resolvePython(s);
    const dbt = resolveDbt(s, python);
    const r = await run([...prefix, dbt, '--version'], env, signal, null).catch((e) => ({ code: -1, out: e.message }));
    const out = redact(r.out || '');
    const fusion = /fusion/i.test(out) || /^dbt\s+2\./m.test(out);
    const ver = (out.match(/installed:\s*([0-9][^\s]*)/) || out.match(/(\d+\.\d+\.\d+[^\s]*)/) || [])[1] || null;
    return { python, dbt, fusion, version: ver, versionOk: r.code === 0, versionText: out.trim().split('\n').slice(0, 6).join('\n') };
  }

  async function start({ deps = false } = {}, signal) {
    if (startPromise) return startPromise;
    if (st.state === 'ready' && child) return info();
    startPromise = doStart({ deps }, signal).finally(() => { startPromise = null; });
    return startPromise;
  }

  async function doStart({ deps }, signal) {
    if (!present()) throw new Error('no dbt_project.yml at the workspace root');
    const s = await readStore();
    if (dbtMissing(s)) { st = { ...st, state: 'error', error: MISSING }; return info(); }
    let prefix;
    try { prefix = shellWords(s.launchPrefix || ''); } catch (e) { st = { ...st, state: 'error', error: e.message }; throw e; }
    const env = await buildEnv(s);
    st = { ...st, state: 'detecting', error: null, ready: null, startedAt: Date.now(), readyMs: null, adc: adcInfo(env, prefix) };
    pushLog('[gh-md-editor] detecting dbt in ' + ws);
    const d = await detect(s, env, prefix, signal);
    if (signal?.aborted) return cancelled();
    st.detect = d; st.engine = d.fusion ? 'fusion' : 'core';
    pushLog('[gh-md-editor] ' + d.dbt + ' --version: ' + (d.version || 'unknown'));
    if (d.fusion) return await startFusionEngine(s, env, prefix, d, signal);
    if (!d.python) { st.state = 'error'; st.error = 'no python found: set "Python" or create .venv in the project'; return info(); }
    st.needsDeps = needsDeps();
    if (st.needsDeps && deps) {
      st.state = 'deps';
      const r = await runDeps(signal, { env, prefix, dbt: d.dbt });
      if (signal?.aborted) return cancelled();
      if (r.code !== 0) { st.state = 'error'; st.error = 'dbt deps failed (exit ' + r.code + '); see logs'; return info(); }
    }
    st.state = 'parsing';
    const targetPath = s.targetPath ? path.resolve(ws, s.targetPath) : path.join(ws, 'target', 'gh-md-editor');
    const argv = [...prefix, d.python, BRIDGE, '--project-dir', ws, '--target-path', targetPath, '--log-path', path.join(targetPath, 'logs')];
    if (s.profilesDir) argv.push('--profiles-dir', path.resolve(ws, s.profilesDir));
    else if (!exists(path.join(ws, 'profiles.yml'))) argv.push('--profiles-dir', process.env.DBT_PROFILES_DIR || path.join(os.homedir(), '.dbt'));
    if (s.target) argv.push('--target', s.target);
    if (s.profile) argv.push('--profile', s.profile);
    st.argv = argv.map((a) => redact(a));
    pushLog('[gh-md-editor] $ ' + st.argv.join(' '));
    return await spawnBridge(argv, env, signal);
  }

  async function startFusionEngine(s, env, prefix, d, signal) {
    st.state = 'parsing';
    const args = [];
    if (s.profilesDir) args.push('--profiles-dir', path.resolve(ws, s.profilesDir));
    if (s.target) args.push('--target', s.target);
    if (s.profile) args.push('--profile', s.profile);
    st.argv = [...prefix, d.dbt, 'lsp', '--project-dir', ws, ...args].map((a) => redact(a));
    pushLog('[gh-md-editor] $ ' + st.argv.join(' '));
    try {
      const e = await startFusion({ argv: [...prefix, d.dbt], ws, env, args, onLog: (t) => pushLog(t),
        onNote: (m) => { if (m.method === 'dbt/lspCompileComplete') { if (!graphAsk) { symbols = null; graphP = null; } if (m.params?.models_count != null) { for (const w of compileWait.splice(0)) w(); } } if (m.method === 'dbt/lspCompileComplete') pushLog('[fusion] compile complete: ' + (m.params?.models_count ?? '?') + ' models, ' + ((m.params?.errors || []).length) + ' errors'); },
        onExit: () => { if (fus === e) { fus = null; graphP = null; if (st.state === 'ready') { st.state = 'error'; st.error = 'dbt lsp (Fusion) exited; restart dbt'; } pushLog('[gh-md-editor] dbt lsp connection closed'); } } });
      if (signal?.aborted) { e.close(); return cancelled(); }
      fus = e;
    } catch (err) { st.state = 'error'; st.error = redact(err.message); pushLog('[gh-md-editor] ' + st.error); return info(); }
    st.state = 'ready'; st.readyMs = Date.now() - st.startedAt;
    st.ready = { dbtVersion: d.version, project: path.basename(ws), target: s.target || null, profile: s.profile || null, caps: fus.caps };
    pushLog('[gh-md-editor] Fusion ready in ' + st.readyMs + ' ms');
    return info();
  }
  // Fusion lineage: listNodes has no source nodes, so sources are rebuilt from the ids models depend on.
  // A listNodes request makes Fusion compile; that compile-complete is the answer arriving, not a change, so
  // it must not drop the graph it is about to fill (else every fetch recompiles and the etag never holds).
  let graphAsk = 0;
  async function fusionGraph(signal) {
    graphAsk++;
    const r = await fus.x('listNodes', ['*'], signal).finally(() => { setTimeout(() => graphAsk--, 50); });
    const items = [], have = new Set();
    for (const n of r.value?.nodes || []) {
      have.add(n.unique_id);
      items.push({ id: n.unique_id, type: n.resource_type, name: n.name, path: n.original_file_path || '', parents: n.depends_on?.nodes || [], ...(n.label ? { label: n.label } : {}), ...(n.config?.materialized ? { mat: n.config.materialized } : {}), ...(n.tags?.length ? { tags: n.tags.slice(0, 12) } : {}) });
    }
    for (const n of [...items]) for (const p of n.parents) if (p.startsWith('source.') && !have.has(p)) {
      have.add(p); const parts = p.split('.');
      items.push({ id: p, type: 'source', name: parts.slice(3).join('.'), path: '', parents: [], src: parts[2] || '' });
    }
    return { items, ms: r.ms };
  }
  // Fusion compiles the saved file (unsaved edits are ignored), then the compiled file is read back.
  async function fusionCompile(rel, signal) {
    const t0 = Date.now();
    const r = await fus.x('compileFile', [fus.uri(rel)], signal);
    let sql = null, error = r.value?.error ? redact(String(r.value.error.message || r.value.error)) : null;
    if (!error && r.value?.file_uri) { try { sql = await fs.promises.readFile(fileURLToPath(r.value.file_uri), 'utf8'); } catch (e) { error = e.message; } }
    const compiledPath = r.value?.file_uri ? path.relative(ws, fileURLToPath(r.value.file_uri)).split(path.sep).join('/') : null;
    return { sql, error, compiledPath, engine: 'fusion', onSave: true, roundMs: Date.now() - t0, target: st.ready?.target || null, dbtVersion: st.ready?.dbtVersion || null };
  }

  function cancelled() { stop(); st.state = 'off'; st.error = 'cancelled'; pushLog('[gh-md-editor] start cancelled'); return info(); }

  function spawnBridge(argv, env, signal) {
    return new Promise((resolve, reject) => {
      let p;
      try { p = spawn(argv[0], argv.slice(1), { cwd: ws, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (e) { st.state = 'error'; st.error = e.message; return reject(e); }
      child = p;
      let buf = '', settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); fn(v); } };
      const onAbort = () => { done(resolve, cancelled()); };
      signal?.addEventListener('abort', onAbort, { once: true });
      p.stderr.on('data', (b) => pushLog(b.toString()));
      p.stdout.on('data', (b) => {
        buf += b.toString();
        if (buf.length > 64 * 1024 * 1024) { pushLog('[gh-md-editor] protocol line too long; stopping'); killGroup(p); return; }
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          let msg; try { msg = JSON.parse(line); } catch { pushLog('[bridge] ' + line); continue; }
          if (msg.event === 'ready') {
            st.state = 'ready'; st.ready = msg; st.readyMs = Date.now() - st.startedAt;
            pushLog('[gh-md-editor] ready in ' + st.readyMs + ' ms: dbt ' + msg.dbtVersion + ', ' + msg.adapterType + ', ' + msg.nodes + ' nodes');
            done(resolve, info());
          } else if (msg.event === 'error') {
            st.state = 'error'; st.error = redact(msg.error?.type + ': ' + msg.error?.message);
            pushLog('[bridge] ' + st.error);
          } else if (msg.id != null && pending.has(msg.id)) {
            const q = pending.get(msg.id); pending.delete(msg.id); q(msg);
          }
        }
      });
      p.on('error', (e) => {
        const m = e.code === 'ENOENT' ? argv[0] + ': command not found on PATH; aliases and shell functions are not supported' : e.message;
        st.state = 'error'; st.error = m; pushLog('[gh-md-editor] ' + m); child = null; done(resolve, info());
      });
      p.on('close', (code, sig) => {
        // A bridge stopped by Stop or a restart exits after its successor started; it owns no state by then.
        const current = child === p;
        if (current) child = null;
        pushLog('[gh-md-editor] bridge exited (' + (sig || code) + ')');
        if (!current) return done(resolve, info());
        for (const q of pending.values()) q({ ok: false, error: { type: 'EngineStopped', message: 'dbt engine stopped' } });
        pending.clear();
        if (st.state !== 'off' && st.state !== 'error') { st.state = code === 0 || sig ? 'off' : 'error'; if (st.state === 'error' && !st.error) st.error = 'dbt bridge exited with code ' + code + '; see logs'; }
        done(resolve, info());
      });
    });
  }

  function request(op, body = {}, signal, timeoutMs = 120000) {
    if (!child || st.state !== 'ready') return Promise.reject(new Error('dbt is not running'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error(op + ' timed out')); }, timeoutMs);
      const onAbort = () => { pending.delete(id); clearTimeout(t); reject(new Error('cancelled')); };
      signal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, (msg) => {
        clearTimeout(t); signal?.removeEventListener('abort', onAbort);
        if (msg.ok) resolve(msg.result); else reject(new Error(redact((msg.error?.type || 'Error') + ': ' + (msg.error?.message || ''))));
      });
      child.stdin.write(JSON.stringify({ id, op, ...body }) + '\n');
    });
  }

  // Idle stop: an engine no request has touched for IDLE_MS is stopped. One unref'd timer, armed
  // only while a bridge runs, so dbt off still means zero timers.
  const IDLE_MS = Math.max(0, Number(process.env.GH_MD_EDITOR_DBT_IDLE_MIN ?? 30)) * 60000;
  let idleTimer = null;
  function touch() {
    if ((child || fus) && st.state === 'ready' && !gitW) armGit();
    clearTimeout(idleTimer); idleTimer = null;
    if (!child || !IDLE_MS) return;
    idleTimer = setTimeout(() => { if (child) { pushLog('[gh-md-editor] idle for ' + IDLE_MS / 60000 + ' min: stopping dbt'); stop(); } }, IDLE_MS);
    idleTimer.unref?.();
  }

  // Follow git: a checkout, switch, reset, merge or pull rewrites HEAD or ORIG_HEAD in the git dir, so one
  // non-recursive watch on that dir sees every branch move. A changed HEAD (branch + commit) runs one full
  // reparse on dbt-core (partial_parse.msgpack deleted first: a checkout can change macros, vars, packages or
  // dbt_project.yml in ways partial parse misses) and restarts Fusion. Runs never pile up: a move while one
  // runs queues exactly one more. Armed while an engine is ready; stop() disarms.
  let gitW = null, gitSig = '', gitTimer = null, branchRun = null, branchAgain = false;
  let compileWait = []; // Fusion: resolvers waiting for a compile that counted models (listNodes is empty before it)
  let branchGen = 0, branchLast = null; // finished branch follows, so a poll that missed the short reparsing window still reloads
  // Package files as of the last follow (or arm): a branch whose packages differ sets pkgChanged, which the
  // browser turns into a "run dbt deps?" prompt; a successful deps run clears it.
  const PKG_FILES = ['packages.yml', 'dependencies.yml', 'package-lock.yml'];
  const pkgSig = () => PKG_FILES.map((f) => { try { return crypto.createHash('sha1').update(fs.readFileSync(path.join(ws, f))).digest('hex'); } catch { return '-'; } }).join(',');
  let pkgBase = null, pkgChanged = null; // pkgChanged: { branch, gen }
  let pkgGen = 0;
  const git = (args) => new Promise((r) => execFile('git', args, { cwd: ws, timeout: 5000 }, (e, out) => r(e ? '' : String(out).trim())));
  const headSig = async () => { const [b, c] = await Promise.all([git(['rev-parse', '--abbrev-ref', 'HEAD']), git(['rev-parse', 'HEAD'])]); return c ? (b === 'HEAD' ? c.slice(0, 7) : b) + ' ' + c : ''; };
  function armGit() {
    gitW = { closed: false, w: null };
    const me = gitW;
    git(['rev-parse', '--absolute-git-dir']).then(async (dir) => {
      if (!dir || me !== gitW) return;
      gitSig = await headSig();
      if (pkgBase === null) pkgBase = pkgSig();
      try {
        me.w = fs.watch(dir, { persistent: false }, (_t, name) => {
          if (name !== 'HEAD' && name !== 'ORIG_HEAD') return;
          clearTimeout(gitTimer);
          gitTimer = setTimeout(checkHead, 700); gitTimer.unref?.();
        });
        me.w.on('error', () => { try { me.w.close(); } catch {} });
      } catch {}
    });
  }
  function disarmGit() { clearTimeout(gitTimer); if (gitW?.w) try { gitW.w.close(); } catch {} gitW = null; }
  async function checkHead() {
    const sig = await headSig();
    if (!sig || sig === gitSig) return;
    gitSig = sig;
    if (branchRun) { branchAgain = true; return; }
    branchRun = followBranch(sig.split(' ')[0]).finally(() => { branchRun = null; if (branchAgain) { branchAgain = false; gitSig = ''; checkHead(); } });
  }
  async function followBranch(branch) {
    const t0 = Date.now();
    st.reparse = { branch, since: t0 };
    symbols = null; graphP = null;
    pushLog('[gh-md-editor] git HEAD moved to ' + branch + ': full reparse');
    try {
      if (fus) {
        const keep = gitW; gitW = null; // keep the watch across the Fusion restart
        stop(); st.error = null; await new Promise((r) => setTimeout(r, 400));
        const compiled = new Promise((r) => { compileWait.push(r); setTimeout(r, 180000); });
        await start({});
        // A fresh Fusion compiles only once something asks it for data: one cheap request starts the compile,
        // and its compile-complete ends the follow (the timeout is only a fallback).
        if (fus) { fus.x('listNodes', ['*']).catch(() => {}); await compiled; }
        if (gitW?.w) try { gitW.w.close(); } catch {}
        gitW = keep;
      } else if (child && st.ready) {
        const r = await request('reparse', { full: true }, undefined, 600000);
        st.ready.nodes = r.nodes; st.ready.counts = r.counts;
      }
      pushLog('[gh-md-editor] reparse for branch ' + branch + ': ' + (Date.now() - t0) + ' ms');
      const sig = pkgSig();
      if (pkgBase !== null && sig !== pkgBase) { pkgChanged = { branch, gen: ++pkgGen }; pushLog('[gh-md-editor] branch ' + branch + ' changed packages: dbt deps offered'); }
      else if (needsDeps()) { pkgChanged = { branch, gen: ++pkgGen }; pushLog('[gh-md-editor] branch ' + branch + ' needs dbt deps (dbt_packages is empty)'); }
      pkgBase = sig;
    } catch (e) { pushLog('[gh-md-editor] reparse for branch ' + branch + ' failed: ' + redact(e.message)); }
    finally { symbols = null; graphP = null; st.reparse = null; branchGen++; branchLast = branch; touch(); }
  }

  // Reparse on save: a saved project file (not build output, packages, logs or a venv) triggers one
  // debounced reparse while the engine is ready.
  const SKIP = /^(target|dbt_packages|logs|\.venv|venv|node_modules|\.git)\//;
  let saveTimer = null;
  function fileSaved(abs) {
    const rel = path.relative(ws, abs).split(path.sep).join('/');
    if (fus && st.state === 'ready' && !rel.startsWith('..') && fusDocs?.eng === fus) {
      // Fusion: an open document gets the saved text, then didSave makes dbt lsp recompile it (diagnostics follow).
      const uri = fus.uri(rel), v = fusDocs.ver.get(uri);
      if (v) fs.promises.readFile(abs, 'utf8').then((text) => {
        fusDocs.ver.set(uri, v + 1);
        fusDocs.cl.handle({ method: 'textDocument/didChange', params: { textDocument: { uri, version: v + 1 }, contentChanges: [{ text }] } });
        fusDocs.cl.handle({ method: 'textDocument/didSave', params: { textDocument: { uri }, text } });
      }, () => {});
      return;
    }
    if (!child || st.state !== 'ready') return;
    if (rel.startsWith('..') || SKIP.test(rel) || !/\.(sql|ya?ml|csv|md|py)$/.test(rel)) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const t0 = Date.now();
      request('reparse', {}, undefined, 600000).then((r) => {
        symbols = null; graphP = null;
        if (st.ready) { st.ready.nodes = r.nodes; st.ready.counts = r.counts; }
        pushLog('[gh-md-editor] reparse after save of ' + rel + ': ' + (Date.now() - t0) + ' ms');
      }, (e) => pushLog('[gh-md-editor] reparse after save failed: ' + redact(e.message)));
      touch();
    }, 800);
    saveTimer.unref?.();
  }

  // Live compile. mode: {incremental: 'auto'|'on'|'off', warehouse: 'cache'|'block'|'allow', defer: bool,
  // favorState: bool, statePath}. Newest wins per path: while one compile of a path is in the bridge, only
  // the latest waiting text is sent next and the ones it replaced resolve {superseded: true}.
  let deferKey = '';
  let symbols = null, symGen = 0, graphP = null, graphGen = 0;
  const lanes = new Map();
  async function applyDefer(mode, s, signal) {
    const statePath = mode.defer ? (mode.statePath || s.deferStatePath || '') : '';
    if (mode.defer && !statePath) return 'defer is on but no state path is set (Launch settings: Defer state path)';
    const key = statePath ? path.resolve(ws, statePath) + '|' + !!mode.favorState : '';
    if (key === deferKey) return null;
    if (key && !exists(path.join(path.resolve(ws, statePath), 'manifest.json'))) return 'defer state has no manifest.json at ' + statePath;
    await request('defer', { statePath: key ? path.resolve(ws, statePath) : null, favorState: !!mode.favorState }, signal);
    deferKey = key;
    return null;
  }
  async function compileOnce(rel, text, mode, signal) {
    if (fus) return fusionCompile(rel, signal);
    const s = await readStore();
    const deferNote = await applyDefer(mode, s, signal);
    const inc = mode.incremental === 'on' ? true : mode.incremental === 'off' ? false : null;
    const wh = mode.warehouse || s.liveCompile || 'cache';
    const t0 = Date.now();
    const r = await request('compile', { text, path: rel, incremental: inc, cache: wh === 'cache', block: wh === 'block' }, signal);
    // dbt-core compiles in memory (the bridge's own target path holds nothing per model); this is
    // where `dbt compile` writes the same model with the default target-path.
    const compiledPath = st.ready?.project ? path.posix.join('target', 'compiled', st.ready.project, rel) : null;
    return { ...r, compiledPath, roundMs: Date.now() - t0, deferNote, defer: !!deferKey, favorState: deferKey.endsWith('|true'), warehouse: wh, target: st.ready?.target || null, dbtVersion: st.ready?.dbtVersion || null };
  }
  // Preview (dbt show style). Compiles the model (or a fragment with Jinja) in the current mode, then
  // the bridge runs it on a worker thread. An abort of the request sends the bridge "cancel", which
  // cancels the warehouse job, then the reply is dropped. BigQuery asks first above previewMaxGb (10).
  async function show(b, signal) {
    const s = await readStore();
    const limit = Math.max(1, Math.min(Number(b.limit) || Number(s.previewLimit) || 500, 10000));
    const rel = relPath(b.path);
    if (fus) return fusionShow(rel, b, limit, signal);
    let sql = String(b.sql || '');
    const mode = { ...(b.mode || {}) };
    if (mode.warehouse === 'block') mode.warehouse = 'cache';
    let c = null;
    if (!sql || /\{[{%]/.test(sql)) {
      c = await compileOnce(rel, sql || String(b.text ?? ''), mode, signal);
      if (c.sql == null) throw new Error(c.error || 'compile failed');
      sql = c.sql;
    }
    const maxBytes = b.confirm ? 0 : Math.round((Number(s.previewMaxGb) || 10) * 1e9);
    const onAbort = () => {
      pushLog('[gh-md-editor] preview cancelled by the client: asking the bridge to cancel');
      request('cancel', {}).catch((e) => pushLog('[gh-md-editor] preview cancel failed: ' + redact(e.message)));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const t0 = Date.now();
    try {
      const r = await request('show', { sql, limit, maxBytes }, signal, 600000);
      return { ...r, limit, roundMs: Date.now() - t0, fragment: !!b.sql, defer: c ? c.defer : !!deferKey, deferNote: c?.deferNote || null, target: st.ready?.target || null, adapterType: st.ready?.adapterType || null };
    } finally { signal?.removeEventListener('abort', onAbort); }
  }
  // Fusion preview: dbt lsp's own "show" command (the one the official dbt extension sends), given the model's
  // URI and, for a selection, its text as `inline`. Fusion compiles and runs it; no bytes estimate, so no
  // previewMaxGb prompt, and a cancel only drops the reply (the warehouse job runs to its end).
  async function fusionShow(rel, b, limit, signal) {
    const t0 = Date.now();
    const r = await fus.x('show', [{ uri: fus.uri(rel), inline: b.sql ? String(b.sql) : undefined, limit: limit + 1 }], signal, 600000);
    const v = r.value || {};
    if (v.error) throw new Error(typeof v.error === 'string' ? v.error : (v.error.message || JSON.stringify(v.error)));
    const cols = (v.columns || []).map((c) => typeof c === 'string' ? { name: c, type: '' } : { name: String(c.name ?? c.column ?? ''), type: String(c.type ?? c.data_type ?? '') });
    const cell = (x) => x === null || ['number', 'string', 'boolean'].includes(typeof x) ? x : JSON.stringify(x);
    const rows = (v.data || v.rows || []).map((row) => (Array.isArray(row) ? row : cols.map((c) => row?.[c.name])).map(cell));
    return { columns: cols, rows: rows.slice(0, limit), truncated: rows.length > limit, total: null, bytes: null, limit, roundMs: Date.now() - t0, fragment: !!b.sql, defer: false, target: null, adapterType: null, engine: 'fusion' };
  }
  function relPath(p) {
    const raw = String(p || '');
    const abs = path.isAbsolute(raw) && raw.startsWith(ws + path.sep) ? raw : path.join(ws, raw.replace(/^\/+/, ''));
    return path.relative(ws, abs).split(path.sep).join('/');
  }
  function compile(p, text, mode = {}, signal) {
    const raw = String(p || '');
    const abs = path.isAbsolute(raw) && raw.startsWith(ws + path.sep) ? raw : path.join(ws, raw.replace(/^\/+/, ''));
    const rel = path.relative(ws, abs).split(path.sep).join('/');
    let lane = lanes.get(rel);
    if (!lane) { lane = { busy: false, next: null }; lanes.set(rel, lane); }
    return new Promise((resolve, reject) => {
      if (lane.next) lane.next.resolve({ superseded: true });
      lane.next = { text, mode, signal, resolve, reject };
      pump(rel, lane);
    });
  }
  function pump(rel, lane) {
    if (lane.busy || !lane.next) return;
    const job = lane.next; lane.next = null;
    if (job.signal?.aborted) { job.reject(new Error('cancelled')); return pump(rel, lane); }
    lane.busy = true;
    compileOnce(rel, job.text, job.mode, job.signal).then(job.resolve, job.reject).finally(() => { lane.busy = false; if (lane.next) pump(rel, lane); else lanes.delete(rel); });
  }

  function stop() {
    deferKey = ''; symbols = null; graphP = null; disarmGit();
    if (fus) { const e = fus; fus = null; e.close(); }
    clearTimeout(idleTimer); idleTimer = null; clearTimeout(saveTimer);
    const p = child; child = null;
    if (p) { try { p.stdin.write(JSON.stringify({ id: 0, op: 'exit' }) + '\n'); } catch {} setTimeout(() => killGroup(p), 300).unref?.(); }
    if (depsChild) killGroup(depsChild);
    if (st.state !== 'error') st.state = 'off';
    st.ready = null;
  }
  function killAll() {
    for (const p of [child, depsChild, fus?.child]) if (p) { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }
  }

  async function runDeps(signal, ctx) {
    let c = ctx;
    if (!c) {
      const s = await readStore();
      const prefix = shellWords(s.launchPrefix || '');
      const env = await buildEnv(s);
      c = { env, prefix, dbt: resolveDbt(s, resolvePython(s)) };
    }
    const argv = [...c.prefix, c.dbt, 'deps'];
    pushLog('[gh-md-editor] $ ' + argv.map((a) => redact(a)).join(' '));
    const r = await run(argv, c.env, signal, (t) => pushLog(t)).catch((e) => ({ code: -1, out: e.message }));
    depsChild = null;
    pushLog('[gh-md-editor] dbt deps exited ' + (r.sig || r.code));
    st.needsDeps = needsDeps();
    if (r.code === 0) { pkgChanged = null; pkgBase = pkgSig(); }
    return r;
  }

  // Macro definitions read straight from the files: {% macro name(args) %} in the project's macro-paths and in
  // each installed package's, with the comment just above (or first inside) the macro and a YAML description.
  // Engine-independent, so Fusion (whose LSP has no hover for project macros) gets the same card as dbt-core.
  async function scanMacros() {
    const t0 = Date.now();
    const roots = [{ dir: ws, pkg: null }];
    try { for (const d of await fsp.readdir(path.join(ws, 'dbt_packages'), { withFileTypes: true })) if (d.isDirectory()) roots.push({ dir: path.join(ws, 'dbt_packages', d.name), pkg: d.name }); } catch {}
    const out = [];
    for (const r of roots) {
      let proj = '';
      try { proj = await fsp.readFile(path.join(r.dir, 'dbt_project.yml'), 'utf8'); } catch {}
      const pkg = r.pkg === null ? null : ((proj.match(/^name:\s*['"]?([\w-]+)/m) || [])[1] || r.pkg);
      const mp = proj.match(/^macro-paths:\s*\[([^\]]*)\]/m);
      const dirs = mp ? mp[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean) : ['macros'];
      const files = [];
      const walk = async (d, depth) => {
        let ents; try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) { const f = path.join(d, e.name); if (e.isDirectory()) { if (depth < 12) await walk(f, depth + 1); } else if (/\.(sql|ya?ml)$/.test(e.name)) files.push(f); }
      };
      for (const d of dirs) await walk(path.join(r.dir, d), 0);
      const yamlDoc = new Map();
      for (const f of files) {
        let text; try { text = await fsp.readFile(f, 'utf8'); } catch { continue; }
        const rel = path.relative(ws, f).split(path.sep).join('/');
        if (!f.endsWith('.sql')) { for (const [k, v] of macroYamlDocs(text)) yamlDoc.set(k, v); continue; }
        for (const m of parseMacroDefs(text)) out.push({ ...m, pkg, path: rel });
      }
      for (const m of out) if (m.pkg === pkg && !m.doc && yamlDoc.has(m.name)) m.doc = yamlDoc.get(m.name);
    }
    return { macros: out, ms: Date.now() - t0 };
  }

  // After a deps run the user asked for: the installed packages change macros and nodes, so dbt-core does
  // one full reparse and Fusion restarts (it loads packages only at start).
  async function reparseAfterDeps() {
    if (fus) { stop(); st.error = null; await new Promise((r) => setTimeout(r, 400)); await start({}); return info(); }
    if (!child || !st.ready) return info();
    const t0 = Date.now();
    const r = await request('reparse', { full: true }, undefined, 600000);
    st.ready.nodes = r.nodes; st.ready.counts = r.counts; symbols = null; graphP = null;
    pushLog('[gh-md-editor] reparse after dbt deps: ' + (Date.now() - t0) + ' ms, ' + r.nodes + ' nodes');
    return info();
  }

  // Fusion reports no adapter until its first compile notification, which may never come, so the
  // function hover falls back to the first `type:` under the project's profile in profiles.yml.
  function profileAdapter() {
    try {
      const name = fs.readFileSync(path.join(ws, 'dbt_project.yml'), 'utf8').match(/^profile:\s*['"]?([\w-]+)/m)?.[1];
      const dirs = [ws, process.env.DBT_PROFILES_DIR, path.join(os.homedir(), '.dbt')].filter(Boolean);
      const file = dirs.map((d) => path.join(d, 'profiles.yml')).find(exists);
      if (!name || !file) return null;
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const i = lines.findIndex((l) => new RegExp('^[\'"]?' + name + '[\'"]?:\\s*$').test(l));
      for (let j = i + 1; i >= 0 && j < lines.length && !/^\S/.test(lines[j]); j++) { const m = lines[j].match(/^\s+type:\s*['"]?(\w+)/); if (m) return m[1]; }
    } catch {}
    return null;
  }

  function rssMb() {
    try { const m = fs.readFileSync('/proc/' + child.pid + '/status', 'utf8').match(/VmRSS:\s*(\d+)/); return m ? Math.round(+m[1] / 1024) : null; } catch { return null; }
  }

  async function info() {
    const s = await readStore();
    const r = st.ready;
    const prefix = (() => { try { return shellWords(s.launchPrefix || ''); } catch { return []; } })();
    const python = resolvePython(s);
    return JSON.parse(redact(JSON.stringify({
      present: present(), missing: present() && dbtMissing(s), state: st.reparse ? 'reparsing' : st.state, reparse: st.reparse?.branch || null, branchGen, branchLast, error: st.error, engine: st.engine,
      dbtVersion: r?.dbtVersion || st.detect?.version || null, adapterType: r?.adapterType || null,
      project: r?.project || null, profile: r?.profile || null, target: r?.target || null,
      nodes: r?.nodes ?? null, counts: r?.counts || null, targets: r?.targets || [], caps: r?.caps || null,
      python: r?.python || python, dbt: st.detect?.dbt || resolveDbt(s, python),
      argv: st.argv || [...prefix, python || 'python', 'bridge.py', '--project-dir', ws],
      fusion: fus ? { port: fus.port, caps: fus.caps, compile: fus.compile ? { adapter: fus.compile.adapter, version: fus.compile.version, models: fus.compile.models_count, errors: (fus.compile.errors || []).length } : null, clients: fus.clients.size, sharesTargetLsp: true } : null,
      readyMs: st.readyMs, importMs: r?.importMs ?? null, loadMs: r?.loadMs ?? null, rssMb: child ? rssMb() : null,
      pid: child?.pid ?? fus?.child.pid ?? null, needsDeps: needsDeps(), envFile: st.envFile ?? null, envKeys: st.envKeys, adc: st.adc,
      settings: s, settingsFile: storeFile, ignored: await ignoredWorkspaceKeys(), workspace: ws,
    })));
  }

  // Browser path shape <-> workspace-relative (see pre above).
  const inPath = (p) => pre && typeof p === 'string' && p.startsWith(pre + '/') ? p.slice(pre.length + 1) : p;
  const outPath = (p) => !pre || typeof p !== 'string' || !p || p.startsWith('/') || p.startsWith('..') || /^[a-z]+:/i.test(p) ? p : pre + '/' + p;
  const PATH_KEYS = new Set(['path', 'uri', 'targetUri']);
  function outPaths(v, key) {
    if (!pre || v === null || typeof v !== 'object') return PATH_KEYS.has(key) ? outPath(v) : v;
    if (Array.isArray(v)) return v.map((x) => outPaths(x));
    const o = {};
    for (const [k, x] of Object.entries(v)) o[key === 'files' ? outPath(k) : k] = outPaths(x, key === 'files' ? undefined : k);
    return o;
  }

  async function handle(req, res, url, { signal, readBody, sendJson: send }) {
    const p = url.pathname.slice('/api/dbt/'.length);
    const sendJson = (r, code, obj) => send(r, code, outPaths(obj));
    const body = async () => { const b = await readBody(req); try { const j = b.length ? JSON.parse(b.toString()) : {}; if (j && typeof j.path === 'string') j.path = inPath(j.path); return j; } catch { return {}; } };
    try {
      if (p === 'status' && req.method === 'GET') {
        const s = present() ? await readStore() : {};
        return sendJson(res, 200, { present: present(), missing: present() && dbtMissing(s), state: st.reparse ? 'reparsing' : st.state, reparse: st.reparse?.branch || null, branchGen, branchLast, needsDeps: present() ? needsDeps() : false, pkgChanged, autoStart: !!s.autoStart });
      }
      if (p === 'info' && req.method === 'GET') return sendJson(res, 200, await info());
      if (p === 'logs' && req.method === 'GET') return sendJson(res, 200, { lines: log.slice(-Number(url.searchParams.get('tail') || 2000)) });
      if (p === 'settings' && req.method === 'GET') return sendJson(res, 200, { settings: await readStore(), file: storeFile, ignored: await ignoredWorkspaceKeys() });
      if (p === 'settings' && req.method === 'PUT') return sendJson(res, 200, { settings: await writeStore(await body()) });
      if (p === 'start' && req.method === 'POST') { const b = await body(); return sendJson(res, 200, await start(b, signal)); }
      if (p === 'restart' && req.method === 'POST') { const b = await body(); stop(); await new Promise((r) => setTimeout(r, 400)); return sendJson(res, 200, await start(b, signal)); }
      if (p === 'stop' && req.method === 'POST') { stop(); st.error = null; st.state = 'off'; return sendJson(res, 200, await info()); }
      if (p === 'deps' && req.method === 'POST') {
        const b = await body();
        const r = await runDeps(signal);
        if (r.code !== 0) return sendJson(res, 500, { code: r.code, error: 'dbt deps failed; see logs', needsDeps: needsDeps() });
        return sendJson(res, 200, { code: 0, error: null, needsDeps: needsDeps(), ...(b.reparse ? { info: await reparseAfterDeps() } : {}) });
      }
      if (p === 'deps-dismiss' && req.method === 'POST') { pkgChanged = null; return sendJson(res, 200, { ok: true }); }
      if (p === 'macros' && req.method === 'GET') return sendJson(res, 200, await scanMacros());
      if (p === 'compile' && req.method === 'POST') { const b = await body(); return sendJson(res, 200, await compile(b.path, String(b.text ?? ''), b.mode || {}, signal)); }
      if (p === 'show' && req.method === 'POST') { const b = await body(); return sendJson(res, 200, await show(b, signal)); }
      if (p === 'functions' && req.method === 'GET') return sendJson(res, 200, sqlFunctions(st.ready?.adapterType || fus?.compile?.adapter || profileAdapter()));
      if (fus && ['symbols', 'macro-chain', 'clear-cache', 'reparse', 'deps'].includes(p)) return sendJson(res, 409, { error: 'not available on the Fusion engine', engine: 'fusion' });
      if (p === 'diagnostics' && req.method === 'GET') {
        // Fusion's publishDiagnostics, keyed by workspace-relative path.
        if (!fus) return sendJson(res, 200, { engine: st.engine, files: {} });
        const files = {};
        for (const [u, d] of fus.diags) if (d.length) { let f; try { f = path.relative(ws, fileURLToPath(u)).split(path.sep).join('/'); } catch { continue; } files[f] = d; }
        return sendJson(res, 200, { engine: 'fusion', files });
      }
      if (p === 'lsp' && req.method === 'POST') {
        // One LSP request through the node-owned Fusion connection (definition, hover, ...). Paths, not URIs.
        if (!fus) return sendJson(res, 409, { error: 'the Fusion engine is not running' });
        const b = await body();
        if (!/^textDocument\/(definition|hover|references|documentSymbol|codeLens)$/.test(String(b.method))) return sendJson(res, 400, { error: 'method not allowed' });
        const rel = String(b.path || '').replace(/^\/+/, '');
        if (rel.startsWith('..') || path.isAbsolute(rel)) return sendJson(res, 400, { error: 'path outside the workspace' });
        const params = { textDocument: { uri: await fusionOpen(rel) }, ...(b.position ? { position: b.position } : {}) };
        const r = await fus.req(b.method, params, signal, 30000);
        const out = JSON.parse(JSON.stringify(r.value ?? null), (k, v) => (k === 'uri' || k === 'targetUri') && typeof v === 'string' && v.startsWith('file:') ? (() => { const a = fileURLToPath(v); return a.startsWith(ws + path.sep) ? path.relative(ws, a).split(path.sep).join('/') : a; })() : v);
        return sendJson(res, 200, { result: out, ms: r.ms });
      }
      if (p === 'symbols' && req.method === 'GET') {
        // Language index (models, sources, macros with file and line). Cached until the manifest changes.
        if (!st.ready) return sendJson(res, 409, { error: 'dbt is not running' });
        if (!symbols) symbols = request('symbols', {}, signal).then((r) => ({ ...r, gen: ++symGen }), (e) => { symbols = null; graphP = null; throw e; });
        const r = await symbols;
        return sendJson(res, 200, url.searchParams.get('have') === String(r.gen) ? { gen: r.gen, unchanged: true } : r);
      }
      if (p === 'macro-chain' && req.method === 'GET') {
        // Macros a file's models or macros call (recursive, dispatch resolved) and who calls them; built from the symbol index.
        if (!st.ready) return sendJson(res, 409, { error: 'dbt is not running' });
        if (!symbols) symbols = request('symbols', {}, signal).then((r) => ({ ...r, gen: ++symGen }), (e) => { symbols = null; graphP = null; throw e; });
        const t0 = performance.now();
        const r = macroChain(await symbols, inPath(url.searchParams.get('path') || ''), url.searchParams.get('name') || '');
        return sendJson(res, 200, { ...r, ms: Math.round((performance.now() - t0) * 10) / 10 });
      }
      if (p === 'graph' && req.method === 'GET') {
        // Lineage, filtered by resource type on the server: the full graph never reaches the browser.
        if (!st.ready) return sendJson(res, 409, { error: 'dbt is not running' });
        // An empty Fusion answer means its compile has not finished yet: answer it, never cache it.
        if (!graphP) graphP = (fus ? fusionGraph(signal) : request('graph', {}, signal).then((r) => ({ items: r.graph }))).then((r) => { if (fus && !r.items.length) graphP = null; return { items: r.items, gen: ++graphGen }; }, (e) => { graphP = null; throw e; });
        const g = await graphP;
        const types = [...new Set((url.searchParams.get('types') || 'model,seed,source').split(',').filter(Boolean))].sort();
        const etag = '"g' + g.gen + '-' + types.join('.') + '"';
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag }); return res.end(); }
        let buf = Buffer.from(JSON.stringify(outPaths({ gen: g.gen, types, ...filterGraph(g.items, new Set(types)) })));
        const headers = { 'content-type': 'application/json', etag, 'cache-control': 'no-cache' };
        if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { buf = gzipSync(buf); headers['content-encoding'] = 'gzip'; }
        res.writeHead(200, headers); return res.end(buf);
      }
      if (p === 'select' && req.method === 'GET') {
        // Lineage selector evaluated by the engine itself, so the canvas shows what `dbt ls --select S
        // --exclude E` lists. Core: dbt's NodeSelector in the bridge. Fusion: listNodes takes a selector
        // but no exclude, so the excluded set is listed separately and subtracted.
        if (!st.ready) return sendJson(res, 409, { error: 'dbt is not running' });
        const sel = (url.searchParams.get('select') || '').trim(), exc = (url.searchParams.get('exclude') || '').trim();
        try {
          if (!fus) return sendJson(res, 200, await request('select', { select: sel, exclude: exc }, signal));
          const t0 = Date.now();
          const list = async (s) => {
            const r = await fus.x('listNodes', [s], signal);
            const e = r.value?.error;
            if (e) { const m = String(e.message || e); if (/no nodes found/i.test(m)) return []; throw new Error(m); }
            return (r.value?.nodes || []).map((n) => n.unique_id);
          };
          // An empty select means every node; Fusion's "*" drops sources nothing depends on, so add "source:*".
          let ids = sel ? await list(sel) : [...(await list('*')), ...(await list('source:*'))];
          if (exc) { const out = new Set(await list(exc)); ids = ids.filter((id) => !out.has(id)); }
          return sendJson(res, 200, { ids: [...new Set(ids)].sort(), ms: Date.now() - t0 });
        } catch (e) { return sendJson(res, 400, { error: redact(String(e.message || e)).replace(/\s+/g, ' ').trim().slice(0, 400) }); }
      }
      if (p === 'clear-cache' && req.method === 'POST') { const r = await request('clear_icache', {}, signal); return sendJson(res, 200, r); }
      if (p === 'reparse' && req.method === 'POST') { const r = await request('reparse', {}, signal, 600000); symbols = null; graphP = null; if (st.ready) { st.ready.nodes = r.nodes; st.ready.counts = r.counts; } return sendJson(res, 200, r); }
      return sendJson(res, 404, { error: 'unknown dbt route' });
    } catch (e) {
      return sendJson(res, 500, { error: redact(e.message || String(e)) });
    } finally { touch(); }
  }

  return { handle, request, stop, killAll, info, present, fileSaved };
}

// {% macro name(args) %} definitions in one file, each with its 1-based line and its doc: a {# #} or -- comment
// right above the tag, else a {# #} comment opening the body.
export function parseMacroDefs(text) {
  const out = [];
  const re = /\{%-?\s*macro\s+([A-Za-z_][\w]*)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    // args: up to the matching close paren, so defaults like f(a, b=(1, 2)) survive
    let i = re.lastIndex, depth = 1, q = '';
    for (; i < text.length && depth; i++) { const c = text[i]; if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '(') depth++; else if (c === ')') depth--; }
    const args = text.slice(re.lastIndex, i - 1).replace(/\s+/g, ' ').trim();
    const line = text.slice(0, m.index).split('\n').length;
    const before = text.slice(0, m.index).replace(/[ \t]*$/, '');
    let doc = '';
    const tail = before.trimEnd(), open = tail.lastIndexOf('{#');
    if (tail.endsWith('#}') && open >= 0) doc = tail.slice(open + 2, -2).replace(/^-|-$/g, '');
    else {
      const ls = tail.split('\n'), got = [];
      for (let k = ls.length - 1; k >= 0 && /^\s*--/.test(ls[k]); k--) got.unshift(ls[k].replace(/^\s*--\s?/, ''));
      doc = got.join('\n');
    }
    if (!doc) { const end = text.indexOf('%}', i); const inner = end >= 0 ? text.slice(end + 2).match(/^\s*\{#-?([\s\S]*?)-?#\}/) : null; if (inner) doc = inner[1]; }
    out.push({ name: m[1], args, line, doc: dedent(doc) });
  }
  return out;
}
const dedent = (s) => {
  const lines = String(s).replace(/^\s*\n|\s+$/g, '').split('\n');
  // the first line often sits right after {# with no indent of its own, so it does not set the indent
  const rest = lines.slice(1).filter((l) => l.trim());
  const pad = rest.length ? Math.min(...rest.map((l) => l.match(/^\s*/)[0].length)) : 0;
  return [lines[0].trim(), ...lines.slice(1).map((l) => l.slice(Math.min(pad, l.match(/^\s*/)[0].length)))].join('\n').trim();
};
// name -> description from a properties file's macros: section (one-line, quoted, or | / > block).
export function macroYamlDocs(text) {
  const out = new Map();
  const lines = text.split(/\r?\n/);
  let inMacros = false, name = null;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    if (/^\S/.test(l)) { inMacros = /^macros:\s*$/.test(l); name = null; continue; }
    if (!inMacros) continue;
    const n = l.match(/^\s*-\s*name:\s*['"]?([\w]+)/); if (n) { name = n[1]; continue; }
    const d = name && l.match(/^(\s*)description:\s*(.*)$/);
    if (!d) continue;
    let v = d[2].trim();
    if (/^[|>][-+]?$/.test(v)) {
      const body = [];
      for (k++; k < lines.length && (!lines[k].trim() || lines[k].match(/^\s*/)[0].length > d[1].length); k++) body.push(lines[k]);
      k--;
      v = dedent(body.join('\n'));
    } else v = v.replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (v) out.set(name, v);
    name = null;
  }
  return out;
}

// Call tree for the models and macros defined in `path` (or the one macro `name` there). Each macro row carries
// its file and line; a dispatching macro also names the implementation dbt picks for this adapter and the other
// candidates in search order. A macro already shown higher up is marked `seen` and not expanded again.
export function macroChain(sym, path, name) {
  const at = (p) => !!p && !!path && (p === path || path.endsWith('/' + p));
  const byId = new Map(sym.macros.map((m) => [m.id, m]));
  const callers = new Map();
  const addCaller = (callee, who) => (callers.get(callee) ?? callers.set(callee, []).get(callee)).push(who);
  for (const m of sym.macros) for (const c of m.calls || []) addCaller(c, { kind: 'macro', id: m.id, name: m.name, pkg: m.pkg, path: m.path, line: m.line });
  for (const n of sym.models) for (const c of n.macros || []) addCaller(c, { kind: n.type, id: n.id, name: n.name, pkg: n.pkg, path: n.path, line: 1 });
  const row = (m) => ({ id: m.id, name: m.name, pkg: m.pkg, path: m.path, line: m.line, callers: (callers.get(m.id) || []).length });
  const seen = new Set();
  let count = 0;
  const expand = (ids, depth) => ids.filter((id) => byId.has(id)).map((id) => {
    const m = byId.get(id); const out = row(m); count++;
    if (m.dispatch) out.dispatch = { name: m.dispatch.name, ns: m.dispatch.ns, impl: m.dispatch.impl, cands: m.dispatch.cands.filter((c) => byId.has(c)).map((c) => row(byId.get(c))) };
    if (seen.has(id)) { out.seen = true; return out; }
    seen.add(id);
    out.children = depth < 12 && count < 2000 ? expand(m.calls || [], depth + 1) : [];
    return out;
  });
  const roots = [];
  for (const n of sym.models) if (at(n.path) && !name) roots.push({ kind: n.type, id: n.id, name: n.name, pkg: n.pkg, path: n.path, line: 1, children: expand(n.macros || [], 1) });
  for (const m of sym.macros) if (at(m.path) && (!name || m.name === name)) {
    seen.clear();
    roots.push({ kind: 'macro', ...row(m), ...(m.dispatch ? { dispatch: expand([m.id], 0)[0].dispatch } : {}), children: expand(m.calls || [], 1), calledBy: callers.get(m.id) || [] });
  }
  return { path, roots, project: sym.project };
}

// Keeps nodes whose type is in `types`. An edge through hidden nodes (a hidden snapshot between two
// models, say) is drawn from the nearest visible ancestors and marked dashed.
export function filterGraph(items, types) {
  const byId = new Map(items.map((n) => [n.id, n]));
  const memo = new Map();
  const visibleAbove = (id) => {
    if (memo.has(id)) return memo.get(id);
    const out = new Set(); memo.set(id, out);
    for (const p of byId.get(id)?.parents || []) {
      const pn = byId.get(p); if (!pn) continue;
      if (types.has(pn.type)) out.add(p); else for (const a of visibleAbove(p)) out.add(a);
    }
    return out;
  };
  const nodes = [], edges = [];
  for (const n of items) {
    if (!types.has(n.type)) continue;
    // Only built resources carry a real materialization; Fusion reports one for exposures too.
    nodes.push({ id: n.id, type: n.type, name: n.name, path: n.path, ...(n.label && n.label !== n.name ? { label: n.label } : {}), ...(n.mat && /^(model|seed|snapshot)$/.test(n.type) ? { mat: n.mat } : {}), ...(n.src ? { src: n.src } : {}), ...(n.tags?.length ? { tags: n.tags } : {}) });
    const seen = new Set();
    for (const p of n.parents || []) {
      const pn = byId.get(p); if (!pn || seen.has(p)) continue;
      if (types.has(pn.type)) { seen.add(p); edges.push([p, n.id, 0]); }
      else for (const a of visibleAbove(p)) if (!seen.has(a) && a !== n.id) { seen.add(a); edges.push([a, n.id, 1]); }
    }
  }
  return { nodes, edges };
}
