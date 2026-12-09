// dbt Fusion engine: wire protocol only. Node owns the one connection to the user's installed `dbt lsp`
// (Fusion 2.x; never bundled) and multiplexes browser clients over it: client request ids are rewritten so
// several clients and node's own calls share the socket; initialize is answered from the cached result;
// didOpen/didClose are reference counted; server-to-client requests are answered here.
// Transport is inverted TCP: we listen on 127.0.0.1:0, dbt lsp connects to --socket=<port>, the listener
// closes after that first accept. Dropping the socket makes dbt lsp exit, so a closed socket means restart.
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PREFIX = 'gmd:';

function framer(onMsg) {
  let buf = Buffer.alloc(0);
  return (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      const h = buf.indexOf('\r\n\r\n'); if (h < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, h).toString());
      if (!m) { buf = buf.subarray(h + 4); continue; }
      const len = +m[1]; if (buf.length < h + 4 + len) return;
      const body = buf.subarray(h + 4, h + 4 + len).toString(); buf = buf.subarray(h + 4 + len);
      try { onMsg(JSON.parse(body)); } catch {}
    }
  };
}

// argv: launch prefix words then the dbt binary. opts: {ws, env, args (extra), onLog, onExit, onNote}
export async function startFusion({ argv, ws, env, args = [], onLog = () => {}, onExit = () => {}, onNote = () => {} }) {
  const server = net.createServer();
  await new Promise((r, j) => { server.once('error', j); server.listen(0, '127.0.0.1', r); });
  const port = server.address().port;
  const full = [...argv, 'lsp', '--project-dir', ws, '--command-prefix', PREFIX, '--socket', String(port), ...args];
  const child = spawn(full[0], full.slice(1), { cwd: ws, env: { ...env, DBT_INVOCATION_ENV: 'lsp' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (b) => onLog(b.toString())); child.stderr.on('data', (b) => onLog(b.toString()));
  const sock = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('dbt lsp did not connect within 60 s')), 60000);
    child.once('error', (e) => { clearTimeout(to); reject(e.code === 'ENOENT' ? new Error(full[0] + ': command not found') : e); });
    child.once('exit', (c) => { clearTimeout(to); reject(new Error('dbt lsp exited ' + c + ' before connecting; see logs')); });
    server.once('connection', (s) => { clearTimeout(to); resolve(s); });
  }).finally(() => server.close());
  const eng = { child, sock, port, argv: full, alive: true, diags: new Map(), compile: null, clients: new Set() };
  let seq = 0;
  const own = new Map(), route = new Map(), open = new Map();
  let compileWaiters = [];
  const send = (m) => { if (eng.alive) sock.write(frame(m)); };
  const frame = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); return 'Content-Length: ' + Buffer.byteLength(s) + '\r\n\r\n' + s; };
  const strip = ({ jsonrpc, ...r }) => r;
  const answer = (m) => {
    if (m.method === 'workspace/configuration') return (m.params?.items || []).map(() => ({}));
    if (m.method === 'workspace/workspaceFolders') return [{ uri: pathToFileURL(ws).href, name: path.basename(ws) }];
    return null;
  };
  sock.on('data', framer((m) => {
    if (m.id !== undefined && m.method) return send({ id: m.id, result: answer(m) });
    if (m.id !== undefined) {
      const o = own.get(m.id); if (o) { own.delete(m.id); return o(m); }
      const r = route.get(m.id); if (r) { route.delete(m.id); r.cl.send({ ...m, id: r.id }); }
      return;
    }
    if (m.method === 'textDocument/publishDiagnostics') eng.diags.set(m.params.uri, m.params.diagnostics || []);
    if (m.method === 'dbt/lspCompileComplete') { eng.compile = { ...m.params, at: Date.now() }; const w = compileWaiters; compileWaiters = []; for (const f of w) f(eng.compile); }
    onNote(m);
    for (const cl of eng.clients) cl.send(m);
  }));
  const gone = () => {
    if (!eng.alive) return; eng.alive = false;
    for (const f of own.values()) f({ error: { code: -32099, message: 'dbt lsp connection closed' } }); own.clear();
    for (const f of compileWaiters) f(null); compileWaiters = [];
    onExit();
  };
  sock.on('close', gone); sock.on('error', () => {}); child.on('exit', gone);

  // Node's own request. Abort sends $/cancelRequest and settles with an error.
  eng.req = (method, params, signal, ms = 120000) => new Promise((resolve, reject) => {
    if (!eng.alive) return reject(new Error('dbt lsp is not running'));
    const id = 'n' + (++seq); const t0 = performance.now();
    const done = (m) => { clearTimeout(to); signal?.removeEventListener('abort', onAbort); m.error ? reject(Object.assign(new Error(m.error.message || 'dbt lsp error'), { code: m.error.code })) : resolve(Object.assign({ value: m.result }, { ms: Math.round(performance.now() - t0) })); };
    const onAbort = () => { own.delete(id); send({ method: '$/cancelRequest', params: { id } }); done({ error: { message: 'cancelled' } }); };
    const to = setTimeout(() => { own.delete(id); done({ error: { message: method + ' timed out' } }); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    own.set(id, done); send({ id, method, params });
  });
  eng.notify = (method, params) => send({ method, params });
  eng.x = (cmd, a, signal, ms) => eng.req('workspace/executeCommand', { command: PREFIX + 'dbt.' + cmd, arguments: a }, signal, ms);
  eng.waitCompile = (ms) => new Promise((r) => { const t = setTimeout(() => r(null), ms); compileWaiters.push((v) => { clearTimeout(t); r(v); }); });
  eng.uri = (rel) => pathToFileURL(path.join(ws, rel)).href;

  // A browser client. send(m) delivers to it; returns {handle(m), detach()}.
  eng.attach = (sendTo) => {
    const cl = { send: sendTo, docs: new Set() };
    eng.clients.add(cl);
    const handle = (m) => {
      if (m.method === 'initialize') return cl.send({ jsonrpc: '2.0', id: m.id, result: eng.initResult });
      if (m.method === 'initialized') return;
      if (m.method === 'shutdown') return cl.send({ jsonrpc: '2.0', id: m.id, result: null });
      if (m.method === 'exit') return detach();
      if (m.method === '$/cancelRequest') { for (const [k, v] of route) if (v.cl === cl && v.id === m.params?.id) send({ method: m.method, params: { id: k } }); return; }
      if (m.method === 'textDocument/didOpen') { const u = m.params.textDocument.uri; cl.docs.add(u); const n = (open.get(u) || 0) + 1; open.set(u, n); if (n > 1) return; }
      if (m.method === 'textDocument/didClose') { const u = m.params.textDocument.uri; if (!cl.docs.delete(u)) return; const n = (open.get(u) || 1) - 1; if (n > 0) { open.set(u, n); return; } open.delete(u); }
      if (m.id !== undefined && m.method) { const eid = 'b' + (++seq); route.set(eid, { cl, id: m.id }); return send({ ...strip(m), id: eid }); }
      if (m.id !== undefined) return; // replies to server requests: answered here already
      send(strip(m));
    };
    const detach = () => {
      if (!eng.clients.has(cl)) return;
      for (const u of [...cl.docs]) handle({ method: 'textDocument/didClose', params: { textDocument: { uri: u } } });
      eng.clients.delete(cl);
      for (const [k, v] of route) if (v.cl === cl) route.delete(k);
    };
    return { handle, detach };
  };

  eng.close = async () => {
    if (eng.alive) { try { await eng.req('shutdown', null, null, 3000); eng.notify('exit', null); } catch {} }
    try { sock.destroy(); } catch {}
    const p = child;
    if (p.exitCode === null && p.signalCode === null) {
      try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} }
      setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, 1500).unref?.();
    }
  };

  const uri = pathToFileURL(ws).href;
  const init = await eng.req('initialize', {
    processId: process.pid, clientInfo: { name: 'gh-md-editor' }, rootUri: uri, rootPath: ws, workspaceFolders: [{ uri, name: path.basename(ws) }],
    capabilities: { workspace: { configuration: true, workspaceFolders: true, executeCommand: {} }, textDocument: { synchronization: { didSave: true }, hover: { contentFormat: ['markdown', 'plaintext'] }, definition: {}, codeLens: {}, publishDiagnostics: {} }, window: { workDoneProgress: true } },
  }, null, 60000);
  eng.initResult = init.value;
  const cmds = init.value?.capabilities?.executeCommandProvider?.commands || [];
  eng.caps = Object.fromEntries(['compileFile', 'show', 'listNodes', 'getProjectInfo', 'clearTarget'].map((c) => [c, cmds.length === 0 || cmds.some((x) => x.endsWith('dbt.' + c))]));
  eng.notify('initialized', {});
  return eng;
}
