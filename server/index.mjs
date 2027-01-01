#!/usr/bin/env node
// gh-md-editor server mode — file server + terminal host.
// Serves the built client bundle, a small REST API for lazy directory
// browsing and mtime-guarded file editing, a streamed ripgrep search and a
// ws+node-pty terminal. Git arrives in a later phase.
//
// Security posture (explicit decision): PERMISSIVE BY DEFAULT — any --host
// works with no auth, for convenience. A loud startup warning fires on
// non-loopback binds (the terminal endpoint is a full shell). Auth is
// opt-in: --auth <token> gates the whole server including the terminal.

import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import { registerServer, patchServer, unregisterServer, listServers, run as runDaemon, VERSION } from './daemon.mjs';
import { createProgressSync } from './progress-sync.mjs';
import { createHostNudge } from './host-nudge.mjs';
import { createPomodoroServer } from './pomodoro-server.mjs';
import { answerOf, createLiveWatch, hashOf } from './live-watch.mjs';
import { createRoadmaps } from './roadmaps.mjs';
import { createActivity } from './activity.mjs';
import { createLearnerSearch } from './learner-search.mjs';
import { createKeyPin } from './learner-search-key.mjs';
import { createMapData } from './map-data.mjs';
import { parseJsonc, readSettingsFile } from './user-settings.mjs';
import { createLearnerSync } from './learner-sync.mjs';
import { demoServer } from './demo-space.mjs';
import { IS_DEMO, inDemoSpace } from './exercise-scan.mjs';
import { blockedWrite, checkHome, findMoved, isMoving, loadMoves, placeOf } from './exercise-place.mjs';
import { agentContext, contextFile, graderWithContext, startsClaude, withContext } from './exercise-agent.mjs';
import { chatLaunchCommand, chatNote, claudeFlags, ensureLauncher, graderNote, replaceFile, sessionKnowsVerdict, verdictFiles } from './exercise-verdict-note.mjs';

// Only a chat about an exercise may carry this, and it is set per chat below.
// Every child copies this process's environment, and a server started from such
// a chat, or by an upgrade, inherits a stale one. Dropped before anything spawns.
delete process.env.PAIR_PROGRAMMING_WATCH;
delete process.env.GMD_EXERCISE_CONTEXT;

// `up` / `down` / `list-servers` never touch the server itself, and node-pty
// just below is a native addon. Dispatch before paying for it. Safe this
// early because ESM evaluates every import in the file before any statement
// in it, so daemon.mjs is already loaded here.
{
  // Every command: name -> run(arguments), which returns the exit code. A new
  // one is added here and in the `--help` text below. The learner commands load
  // on demand, so a plain server start never pays for them.
  const daemon = (name) => (args) => runDaemon(name, args);
  const learner = (fn) => async (args) => (await import('./learner-cli.mjs'))[fn](args);
  const map = (fn) => async (args) => (await import('./map-cli.mjs'))[fn](args);
  const COMMANDS = {
    up: daemon('up'),
    down: daemon('down'),
    ls: daemon('ls'),
    'list-servers': daemon('list-servers'),
    upgrade: daemon('upgrade'),
    brief: learner('runBrief'),
    search: learner('runSearch'),
    guesses: map('runGuesses'),
    unplaced: map('runUnplaced'),
    focus: async (args) => (await import('./focus-cli.mjs')).runFocus(args),
    verdict: async (args) => (await import('./verdict-cli.mjs')).runVerdict(args),
    exercises: async (args) => (await import('./exercise-move-cli.mjs')).runExercises(args),
    demo: async (args) => (await import('./demo-space.mjs')).runDemo(args),
    exercises: async (args) => (await import('./exercise-move-cli.mjs')).runExercises(args),
  };
  // These came later: a folder of that name was served before, and still is
  // unless a flag says the command is meant.
  const FOLDER_FIRST = ['unplaced', 'focus', 'verdict', 'exercises'];
  const sub = process.argv[2];
  const isFolder = (name) => {
    try { return statSync(path.resolve(process.cwd(), name)).isDirectory(); } catch { return false; }
  };
  // `focus list` and `focus <id or link>`: a word after it is never a server option.
  const asksFocus = sub === 'focus' && process.argv[3] !== undefined && !process.argv[3].startsWith('-');
  const givesVerdict = sub === 'verdict' && ['pass', 'retry'].includes(process.argv[3]);
  const movesExercises = sub === 'exercises' && ['move', 'where', 'root'].includes(process.argv[3]);
  const servesFolder = FOLDER_FIRST.includes(sub) && isFolder(sub) && !asksFocus && !givesVerdict && !movesExercises && !process.argv.slice(3).some((a) => ['--json', '--help', '-h'].includes(a));
  if (sub !== undefined && Object.hasOwn(COMMANDS, sub) && !servesFolder) {
    process.exit(await COMMANDS[sub](process.argv.slice(3)));
  }

  // Levenshtein, only ever used to turn a mistyped subcommand into a
  // suggestion — past a couple of edits it is not a typo, it is a directory.
  const distance = (a, b) => {
    const row = [...Array(b.length + 1).keys()];
    for (let i = 1; i <= a.length; i++) {
      let diag = row[0];
      row[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const above = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
        diag = above;
      }
    }
    return row[b.length];
  };

  // Everything that is not a subcommand is taken as the directory to serve,
  // which turns a mistyped command into a server rooted at a folder nobody
  // meant — on an auto-picked port, printing a url as though it had worked.
  // `list-server` for `list-servers` cost a real debugging session. A word
  // that close to a command name, naming nothing on disk, is a typo every
  // time; a directory that genuinely carries the name still wins, because the
  // existence check comes first.
  if (typeof sub === 'string' && !sub.startsWith('-')) {
    const near = isFolder(sub) ? null : Object.keys(COMMANDS).find((s) => distance(sub, s) <= 2);
    if (near) {
      console.error(`gh-md-editor: unknown command '${sub}' — did you mean '${near}'?`);
      console.error('  a bare argument is the directory to serve; `--help` lists the commands.');
      process.exit(2);
    }
  }
}
// Set for one grading only. A server started from inside one would hand it to
// every chat, and `verdict` would then record nothing. The command above needs it.
delete process.env.GMD_GRADING;

// A pty and ripgrep are the two native pieces of this server, and both used to
// be the user's problem: node-pty compiled from source (make/g++/python3, or
// the whole install aborted) and ripgrep had to already be on PATH or search
// silently found nothing. Both are now OPTIONAL dependencies whose packages
// ship per-platform PREBUILT binaries — npm downloads only the one matching
// this host, there is no compiler and no postinstall download, and a platform
// nobody built for degrades instead of aborting. That last part is
// load-bearing: as a hard dependency a failed native build killed
// `npx @luutuankiet/gh-md-editor` outright, and because npm hides
// install-script output the symptom was brutal — NOTHING printed, exit 1
// (measured on Node 24 + a host without make).
const require_ = createRequire(import.meta.url);

// Prebuilt archives lose the executable bit distressingly often. Upstream
// node-pty 1.1.0 publishes its macOS spawn-helper as 0644 inside the tarball
// itself, which turns the terminal on every Mac into "posix_spawnp failed" —
// verified by unpacking the published package. The binaries used here have
// correct modes, so this is insurance: a couple of syscalls at boot against a
// class of packaging bug that is invisible until a user hits it.
async function ensureExec(file) {
  try {
    const st = await fs.stat(file);
    if (!(st.mode & 0o111)) await fs.chmod(file, 0o755);
    return true;
  } catch {
    return false;
  }
}

// Prebuilts live in a sibling package named for the platform, resolved the
// same way the loader itself resolves them.
function nativePkgDir(name) {
  try {
    return path.dirname(require_.resolve(`${name}/package.json`));
  } catch {
    return null;
  }
}

let pty = null;
let ptyError = '';
try {
  // Heal before the first spawn, not after a user has already been told their
  // terminal is broken.
  const dir = nativePkgDir(`@lydell/node-pty-${process.platform}-${process.arch}`);
  if (dir) await ensureExec(path.join(dir, 'spawn-helper'));
  pty = (await import('@lydell/node-pty')).default;
} catch (e) {
  ptyError = String(e?.message ?? e).split('\n')[0];
}

// Search and quick open are whole panels that go quietly empty without
// ripgrep, which is the worst failure shape there is: nothing looks broken,
// results just never appear. So it ships with the package. A host `rg` is the
// fallback for platforms the prebuilt does not cover.
let rgBin = '';
try {
  // import(), not require(): the package's loader is an ES module, and
  // require()ing one throws ERR_REQUIRE_ESM on Node 20.12 while working fine
  // on 22. Both are inside the >=20 range this package claims, and the throw
  // is swallowed by the catch below — so the require() form fails invisibly on
  // older-Node machines and quietly gives back the empty search panel this is
  // meant to fix.
  const mod = await import('@vscode/ripgrep');
  const rgPath = mod.rgPath ?? mod.default?.rgPath;
  if (rgPath && await ensureExec(rgPath)) rgBin = rgPath;
} catch { /* no prebuilt for this platform — fall back below */ }
if (!rgBin && onPath('rg')) rgBin = 'rg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { accessSync, existsSync, constants as fsConstants, createWriteStream, closeSync, mkdirSync, watch as fsWatch, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import zlib from 'node:zlib';
import https from 'node:https';
import dns from 'node:dns';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDbtManager } from './dbt/manager.mjs';
import { resolveWrittenPaths } from './path-links.mjs';
import { copyPrompt } from './prompt-copy.mjs';
import { ChatError, SCROLL_KEYS, createTmuxChats, isTmuxId } from './tmux-chats.mjs';
import { scriptScope, scriptRoots, folderPattern, scriptEnvironment, scopeAllowed, scriptServersToStop, SCRIPT_SERVERS_MAX, forgetFailedBuild, withoutImportErrors } from './lsp-scripts.mjs';
import { customServers, customView } from './lsp-custom.mjs';
import { ignoredBeside, offerFolder, placedExercise, placedMirror, programFolders, projectTy, rememberedFolder, startFolder, underTySettings } from './lsp-exercises.mjs';
import { homeFolder } from './exercise-place.mjs';
import { lspRecord, lspUnrecord, lspDropPidfile, lspSweepOrphans, lspPruneCaches, pdeathsigWrap, jdtlsDirs, jdtlsRoot, duBytes, sharedCaches } from './lsp-lifecycle.mjs';
import { createExercises, exerciseDirOf } from './exercises.mjs';
import { HEADINGS, entryFile } from './exercise-entry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist', 'web');
const MAX_FILE = 5 * 1024 * 1024; // 5MB read guard
const MAX_BODY = 10 * 1024 * 1024;

// --- CLI -------------------------------------------------------------------
const argv = process.argv.slice(2);
let host = '127.0.0.1';
let port = 8790;
let auth = null;
let rootArg = '.';
const folders = [];
let tunnel = null;      // 'cloudflared' | 'funnel'
let tunnelBin = null;   // explicit binary path override
// A flag this server does not know must stop it: ignored, it starts a server
// that is missing the very thing that was asked for.
const badUsage = (message) => {
  console.error(`gh-md-editor: ${message}`);
  console.error('  `gh-md-editor --help` lists the flags and commands.');
  process.exit(2);
};
const valueOf = (flag, value) => {
  // A generated auth token can start with a dash; no other value does.
  if (value === undefined || (flag !== '--auth' && value.startsWith('-'))) badUsage(`${flag} needs a value`);
  return value;
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') continue; // npm and npx habits put one before the flags
  if (a === '--host') host = valueOf(a, argv[++i]);
  else if (a === '--port' || a === '-p') {
    const value = valueOf(a, argv[++i]);
    port = Number(value);
    if (!/^\d+$/.test(value) || port > 65535) badUsage(`${a} needs a port number, not '${value}'`);
  }
  else if (a === '--auth') auth = valueOf(a, argv[++i]);
  else if (a === '--tunnel') {
    // Optional value: bare `--tunnel` means cloudflared — the zero-setup path
    // (no account, real TLS, WebSocket-clean, phone-openable).
    tunnel = argv[i + 1] && !argv[i + 1].startsWith('--') && ['cloudflared', 'funnel'].includes(argv[i + 1])
      ? argv[++i]
      : 'cloudflared';
  }
  else if (a === '--tunnel-bin') tunnelBin = valueOf(a, argv[++i]);
  else if (a === '--version' || a === '-v') {
    console.log(VERSION);
    process.exit(0);
  }
  else if (a === '--help' || a === '-h') {
    console.log('usage: gh-md-editor [dir] [--host 127.0.0.1] [--port|-p 8790] [--auth <token>] [--tunnel [cloudflared|funnel]] [--tunnel-bin <path>]');
    console.log('       gh-md-editor --version|-v');
    console.log('');
    console.log('  background mode — outlives the ssh session that started it:');
    console.log('    gh-md-editor up [dir] [-p PORT] […]   start detached, print the url, return');
    console.log('    gh-md-editor list-servers             every running server + its url  (alias: ls)');
    console.log('    gh-md-editor down [-p PORT] [--all]   stop one, pick from a list, or stop all');
    console.log('    gh-md-editor upgrade [-p PORT]        restart running servers onto this version');
    console.log('    gh-md-editor up --help                more on background mode');
    console.log('');
    console.log('  learning:');
    console.log('    gh-md-editor focus [--json]              show the active focus session, its notes and what is left');
    console.log('    gh-md-editor focus list [--json]         every focus session, with its progress and its link');
    console.log("    gh-md-editor focus '<id or link>'        show one focus session; quote a link, it holds a #");
    console.log('    gh-md-editor focus create --file <draft> save a planned focus session for a task, and print its link');
    console.log("    gh-md-editor focus change '<id or link>' --file <draft>  replace fields of one; focus remove deletes one");
    console.log("    gh-md-editor focus select '<expression>' list the exercises an expression names, e.g. +git,state:new");
    console.log('');
    console.log('    gh-md-editor verdict pass|retry --message "..."');
    console.log('                                             record a check done in a chat, from the exercise folder');
    console.log('');
    console.log('    gh-md-editor exercises move|where|root   move exercises to the exercise folder, or see where they are;');
    console.log('    gh-md-editor exercises free <set>/<name> say if a name is free for a new exercise, on every synced host;');
    console.log('                                             add --help for the options');
    console.log('');
    console.log('    gh-md-editor demo                        open a practice space, separate from your own exercises');
    console.log('    gh-md-editor demo --reset | --remove     start it over, or stop and delete it');
    console.log('');
    console.log('  the exercise home:');
    console.log('    gh-md-editor exercises move|where|root   where your exercises live (--help)');
    console.log('  the Map:');
    console.log('    gh-md-editor unplaced [--json]           list what the Map could not place');
    console.log('    gh-md-editor guesses <file>              check a file of guessed links and install it');
    console.log('    gh-md-editor guesses <file> --dry-run    show what the file would change, write nothing');
    console.log('');
    console.log('  --tunnel        public HTTPS URL, auth forced on. Downloads cloudflared once');
    console.log('                  into ~/.cache/gh-md-editor if it is not already installed.');
    console.log('  --tunnel funnel Tailscale Funnel instead — needs tailscale installed and logged in.');
    console.log('');
    console.log('  optional host tools: ripgrep (search + quick open), git (source control),');
    console.log('  a C toolchain (integrated terminal). Everything else works without them.');
    process.exit(0);
  } else if (!a.startsWith('-')) folders.push(a);
  else {
    const [name, value] = a.split(/=(.*)/s);
    const known = ['--host', '--port', '--auth', '--tunnel', '--tunnel-bin'].includes(name);
    badUsage(known && value !== undefined ? `write \`${name} ${name === '--auth' ? '<token>' : value}\`, not \`${name}=…\`` : `unknown flag '${name}'`);
  }
}
// The last folder wins, but an earlier word that is no folder was a command.
for (const folder of folders) {
  rootArg = folder;
  try { if (statSync(path.resolve(process.cwd(), folder)).isDirectory()) continue; } catch { /* reported below */ }
  break;
}
// A tunnel URL is reachable by the whole internet and /api/pty is a shell —
// force auth on. The token is minted server-side (not user-supplied) so a
// bare `--tunnel` can never ship an unauthenticated public shell.
if (tunnel && !auth) auth = crypto.randomBytes(16).toString('base64url');
const ROOT = path.resolve(process.cwd(), rootArg);
// A root that does not exist used to start a perfectly healthy server over an
// empty tree, so the mistake only surfaced later as "why is my workspace
// empty". Whatever produced the path — a typo, a stale shell alias, a deleted
// checkout — there is nothing to serve and nothing this process can do about
// it.
try {
  if (!statSync(ROOT).isDirectory()) throw new Error('not a directory');
} catch {
  console.error(`gh-md-editor: cannot serve ${ROOT} — no such directory.`);
  console.error('  a bare argument is the directory to serve; `--help` lists the commands.');
  process.exit(2);
}
// Shipped alongside this file and prepended to every integrated shell's PATH,
// which is what makes `code-gh` resolve inside the terminal and nowhere else.
const DEMO = demoServer(ROOT);
const BIN_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), 'bin');

// --- helpers ---------------------------------------------------------------

// Resolve a client-supplied path. Relative paths resolve against ROOT and
// reject escapes; absolute paths pass through (see note in the body).
function resolveSafe(rel) {
  // Absolute paths pass through on purpose: the workspace browser anchors
  // sessions anywhere on the machine, and the terminal is already a full
  // shell as the running user — the root jail guards against *accidental*
  // escapes, so it keeps applying to relative paths only.
  if (typeof rel === 'string' && path.isAbsolute(rel)) return path.resolve(rel);
  const abs = path.resolve(ROOT, rel ?? '.');
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  return abs;
}

// The shape a path takes on its way back to the browser. Inside the served
// root it stays relative, so URLs and session keys match every workspace that
// already exists; outside it stays absolute, because the relative form would
// be '../..' — exactly the shape resolveSafe rejects the moment the client
// sends it back, which turned an outside-root open into a dead tab.
function toClientPath(abs) {
  if (abs === ROOT) return '.';
  if (abs.startsWith(ROOT + path.sep)) return path.relative(ROOT, abs);
  return abs;
}

// Why nothing may be written at `abs` now: its exercise is being moved, or has
// moved, and a write would bring the old folder back. Null when it may.
// `whole` also covers a folder that holds an exercise being moved.
async function moveRefusal(abs, { whole = false } = {}) {
  const moves = await loadMoves(LSP_CONFIG_HOME);
  const real = await realOf(abs);
  const inside = whole ? (moves.lock?.sets ?? []).flatMap((set) => [set.from, set.to]).find((set) => set.startsWith(real + path.sep) && isMoving(set, moves)) : null;
  const hit = blockedWrite(inside ?? real, moves);
  return hit && { code: hit.code, error: hit.message, ...(hit.movedTo ? { movedTo: toClientPath(hit.movedTo) } : {}) };
}

// The real path of something that may not exist, through its nearest folder that does.
async function realOf(abs) {
  const real = await fs.realpath(abs).catch(() => null);
  if (real || path.dirname(abs) === abs) return real ?? abs;
  return path.join(await realOf(path.dirname(abs)), path.basename(abs));
}

const sendRefusal = (res, { code, ...body }) => sendJson(res, code, body);

// Opt-in auth (--auth <token>): accepted as ?token= query, x-auth-token
// header, or the gmd_token cookie the server sets after a query-token hit —
// so the browser client needs zero token plumbing beyond the initial URL.
function authorized(req, url) {
  if (!auth) return true;
  if (url.searchParams.get('token') === auth) return true;
  if (req.headers['x-auth-token'] === auth) return true;
  const cookies = (req.headers.cookie ?? '').split(/;\s*/);
  return cookies.includes(`${TOKEN_COOKIE}=${auth}`) || cookies.includes(`gmd_token=${auth}`);
}
// Cookies are scoped by host, not port, so two servers on one host with one
// shared name kept overwriting each other's token and every call after that
// failed with 401. The port in the name keeps them apart; the old name is still
// read so pages opened before an upgrade stay signed in.
const TOKEN_COOKIE = `gmd_token_${port}`;
// Lax, not Strict: a link from another host's fleet list must carry it; POSTs already need a JSON content type.
const rememberSignIn = (res) =>
  res.setHeader('set-cookie', `${TOKEN_COOKIE}=${auth}; Max-Age=${90 * 24 * 60 * 60}; HttpOnly; SameSite=Lax; Path=/`);
const isPageLoad = (req, url) =>
  req.method === 'GET' && !url.pathname.startsWith('/api/') && (req.headers.accept ?? '').includes('text/html');

// Reloading keeps the whole address, with the part after # that never reaches the server.
const SIGN_IN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign in</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1117; color: #e6edf3; font: 14px system-ui, sans-serif; }
form { display: grid; gap: 12px; width: min(320px, 90vw); }
h1 { margin: 0; font-size: 20px; } p { margin: 0; color: #9198a1; } #why { color: #ff7b72; min-height: 1.4em; }
input, button { font: inherit; padding: 8px 10px; border-radius: 6px; border: 1px solid #3d444d; background: #151b23; color: inherit; }
button { background: #238636; cursor: pointer; }
</style></head><body><form method="post"><h1>Sign in</h1>
<p>This server needs its access token, the value it was started with after --auth. This browser stays signed in for 90 days.</p>
<label for="token">Access token</label><input id="token" type="password" autocomplete="current-password" required autofocus>
<button>Sign in</button><p id="why" role="alert"></p></form>
<script>
const why = document.getElementById('why');
document.querySelector('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  why.textContent = '';
  try {
    const token = document.getElementById('token').value.trim();
    const answer = await fetch('/api/sign-in', { method: 'POST', headers: { 'x-auth-token': token } });
    if (!answer.ok) { why.textContent = 'That token is not right.'; return; }
    const address = new URL(location.href);
    address.searchParams.delete('token');
    history.replaceState(null, '', address);
    location.reload();
  } catch { why.textContent = 'Could not sign in. Check the token and that the server is running.'; }
});
</script></body></html>`;

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

// --- API handlers ----------------------------------------------------------

async function apiRoot(res) {
  // The hostname is what lets one browser tab be told apart from another when
  // several machines are each serving a workspace of their own.
  sendJson(res, 200, { root: ROOT, sep: path.sep, host: os.hostname() });
}

// One directory per call — the lazy-tree contract. The client fetches a
// directory only when the user expands it; no upfront workspace scan.
// Where a missing folder of a moved exercise, or a moved set, is now. Null when
// it was not moved, or when what is there now is not a folder.
async function movedFolder(abs) {
  const to = findMoved(await realOf(abs), await loadMoves(LSP_CONFIG_HOME));
  return to && (await fs.stat(to).catch(() => null))?.isDirectory() ? toClientPath(to) : null;
}

// The page's address when its workspace is the old folder of a moved exercise or
// set: the same address at the new place. Null when the folder is there, or was
// never moved. `moved-from` lets the page keep the tabs saved for the old folder.
async function movedWorkspaceUrl(url) {
  const folder = url.searchParams.get('folder');
  const abs = folder ? resolveSafe(folder) : null;
  const gone = abs && await fs.stat(abs).then(() => false, (e) => e.code === 'ENOENT');
  const to = gone ? await movedFolder(abs) : null;
  if (!to) return null;
  const query = new URLSearchParams(url.search);
  query.set('folder', to);
  query.set('moved-from', folder);
  // A path that climbs out of the old folder (`../../src/a.js`) would climb out
  // of the new one to somewhere else.
  for (const key of ['file', 'dir']) {
    const target = path.join(abs, query.get(key) ?? '');
    if (target === abs || target.startsWith(abs + path.sep)) continue;
    const now = existsSync(target) ? target : findMoved(await realOf(target), await loadMoves(LSP_CONFIG_HOME)) ?? target;
    query.set(key, path.relative(resolveSafe(to), now));
  }
  // One leading slash only: //name would send the browser to another site.
  return `${url.pathname.replace(/^\/+/, '/')}?${query}`;
}

async function apiTree(res, params) {
  const abs = resolveSafe(params.get('path') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (e) {
    const movedTo = e.code === 'ENOENT' ? await movedFolder(abs) : null;
    return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e), ...(movedTo ? { movedTo } : {}) });
  }
  // A symlink is classified by what it points AT, never by being a link.
  // readdir reports lstat types, so a symlinked directory used to arrive as
  // neither dir nor file, and the explorer has no branch for that third
  // shape: no chevron, no expand, and a click asked the file endpoint for a
  // directory. The flag survives for the icon; behaviour keys off `type`.
  const out = await Promise.all(entries.map(async (e) => {
    if (!e.isSymbolicLink()) return { name: e.name, type: e.isDirectory() ? 'dir' : 'file' };
    // A broken link degrades to a file so the read error surfaces in a tab
    // rather than as a folder that opens onto nothing.
    let type = 'file';
    try { type = (await fs.stat(path.join(abs, e.name))).isDirectory() ? 'dir' : 'file'; } catch {}
    return { name: e.name, type, link: true };
  }));
  out.sort((a, b) =>
    (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) ||
    a.name.localeCompare(b.name)
  );
  // ws= is the open workspace. Older clients omit it and keep the old answer.
  const wsAbs = params.has('ws') ? resolveSafe(params.get('ws') || '.') : null;
  const bounded = wsAbs && (abs === wsAbs || abs.startsWith(wsAbs + path.sep)) && await wsIgnoredByParent(wsAbs);
  const ignored = await ignoredNames(abs, out, bounded ? path.dirname(wsAbs) : '');
  for (const e of out) if (ignored.has(e.name)) e.ignored = true;
  sendJson(res, 200, { entries: out });
}

// One spawn per directory listing, never one per entry: the plumbing reads
// NUL-delimited paths from stdin and echoes back only the ignored ones, so a
// single call answers the whole level. Exit 1 (nothing matched) and 128 (not
// a work tree) are both silent no-ops — a folder outside any repo simply has
// nothing to dim. `ceiling` stops git looking for a repository above it, so
// an enclosing repo's rules cannot reach below it (wsIgnoredByParent).
async function ignoredNames(dir, entries, ceiling) {
  const set = new Set();
  if (!entries.length) return set;
  const input = entries.map((e) => e.name).join('\0') + '\0';
  const r = await git(['check-ignore', '--stdin', '-z'], dir, input, ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : undefined);
  if (r.code !== 0) return set;
  for (const name of r.out.split('\0')) if (name) set.add(name);
  return set;
}

// The workspace root is the ignore boundary. A workspace opened on a folder
// that its enclosing repo ignores (an agent's scratch folder under tmp/, say)
// is browsed as a project of its own, so the enclosing repo's rules must not
// reach into it. Left alone, the explorer dimmed every row, source control
// showed the whole enclosing repo, and a pattern in the enclosing .gitignore
// (*.csv, logs/) hid files from search and quick open. Callers bound git with
// GIT_CEILING_DIRECTORIES at the workspace's parent and rg with
// --no-ignore-parent; rules inside the workspace (its own .gitignore for rg,
// nested repos for git) still apply. A workspace that is not ignored gets
// false and behaves exactly as before. Cached briefly: the tree asks on every
// listing.
const wsIgnoredCache = new Map(); // wsAbs → {at, v}
async function wsIgnoredByParent(wsAbs) {
  if (!wsAbs) return false;
  const hit = wsIgnoredCache.get(wsAbs);
  if (hit && Date.now() - hit.at < 10_000) return hit.v;
  const up = path.dirname(wsAbs);
  // Exit 0 is ignored; 1 is not; 128 is "not inside a work tree".
  // Cached as a promise so a burst of listings shares one probe, and run
  // outside gitReader so one client leaving cannot answer for the others.
  const v = up !== wsAbs && gitReader.exit(() => git(['check-ignore', '-q', '--', path.basename(wsAbs)], up)).then((r) => r.code === 0);
  wsIgnoredCache.set(wsAbs, { at: Date.now(), v });
  return v;
}

// Directory listing for the workspace browser. Unlike /api/tree this speaks
// ABSOLUTE paths and may leave the served root — its whole job is picking
// the next anchor. Dotfolders are listed, as VS Code's remote dialog does.
// ?path= may be absolute, `~` or `~/x` (the server user's home), or relative:
// relative to ?base= (a served-root path such as the workspace) when given,
// else to the root. ?exec=1 adds `exec: true|false` on file entries, for the
// toolchain pickers that want executables. Like the workspace picker this
// deliberately lists outside the served root; auth is the usual token.
async function apiBrowse(res, params) {
  let raw = params.get('path') || '';
  const home = os.homedir();
  if (home && (raw === '~' || raw.startsWith('~/'))) raw = path.join(home, raw.slice(1));
  const baseRaw = params.get('base');
  const base = baseRaw ? resolveSafe(baseRaw) ?? ROOT : ROOT;
  const abs = !raw ? base : path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
  const wantExec = params.get('exec') === '1';
  let dirents;
  try {
    dirents = await fs.readdir(abs, { withFileTypes: true });
  } catch (e) {
    return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e), path: abs });
  }
  const out = [];
  for (const e of dirents) {
    let type = e.isDirectory() ? 'dir' : 'file';
    // A symlinked directory must be descendable, so links resolve to what
    // they point at (broken ones degrade to plain files).
    if (e.isSymbolicLink()) {
      try { type = (await fs.stat(path.join(abs, e.name))).isDirectory() ? 'dir' : 'file'; } catch { type = 'file'; }
    }
    const entry = { name: e.name, type };
    if (wantExec && type === 'file') {
      try { await fs.access(path.join(abs, e.name), fsConstants.X_OK); entry.exec = true; } catch { entry.exec = false; }
    }
    out.push(entry);
  }
  out.sort((a, b) =>
    (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) ||
    a.name.localeCompare(b.name)
  );
  const parent = path.dirname(abs);
  sendJson(res, 200, { path: abs, parent: parent === abs ? null : parent, sep: path.sep, entries: out });
}

const FILE_CHUNK = 256 * 1024;

// The first `size` bytes of an open file, one chunk in memory at a time.
async function* fileChunks(fh, size) {
  for (let at = 0; at < size;) {
    const buf = Buffer.allocUnsafe(Math.min(FILE_CHUNK, size - at));
    const { bytesRead } = await fh.read(buf, 0, buf.length, at);
    if (!bytesRead) return; // the file shrank
    at += bytesRead;
    yield buf.subarray(0, bytesRead);
  }
}

// Send an open file as the body. The caller owns the handle. A file that shrank
// cannot fill its content-length, so the connection is cut: the client sees a
// failed download instead of waiting for bytes that never come.
async function sendFileBody(res, fh, size) {
  const body = async function* () {
    let sent = 0;
    for await (const chunk of fileChunks(fh, size)) { sent += chunk.length; yield chunk; }
    if (sent < size) throw new Error('file shrank while it was being sent');
  };
  await pipeline(body, res).catch(() => { res.destroy(); });
}

// The same JSON sendJson would write for {content, mtimeMs, size}, in pieces.
async function* fileJson(fh, st) {
  const decoder = new StringDecoder('utf8');
  const escaped = (s) => JSON.stringify(s).slice(1, -1);
  yield '{"content":"';
  for await (const chunk of fileChunks(fh, st.size)) yield escaped(decoder.write(chunk));
  yield `${escaped(decoder.end())}","mtimeMs":${st.mtimeMs},"size":${st.size}}`;
}

async function apiFileGet(res, params) {
  const abs = resolveSafe(params.get('path'));
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  let st;
  try {
    st = await fs.stat(abs);
  } catch (e) {
    return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e) });
  }
  if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
  if (st.size > MAX_FILE) return sendJson(res, 413, { error: `file too large (${st.size} bytes, cap ${MAX_FILE})`, size: st.size });
  if (st.size > FILE_CHUNK) {
    const fh = await fs.open(abs, 'r');
    try {
      const head = Buffer.alloc(8192);
      await fh.read(head, 0, head.length, 0);
      if (looksBinary(head)) return sendJson(res, 200, { binary: true, size: st.size, mtimeMs: st.mtimeMs });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      await pipeline(fileJson(fh, st), res).catch(() => { res.destroy(); });
    } finally { await fh.close(); }
    return;
  }
  // Read whole: small, and a /proc file reports size 0 but has content.
  const buf = await fs.readFile(abs);
  if (looksBinary(buf)) return sendJson(res, 200, { binary: true, size: st.size, mtimeMs: st.mtimeMs });
  sendJson(res, 200, { content: buf.toString('utf8'), mtimeMs: st.mtimeMs, size: st.size });
}

// A text file of any size as raw bytes, for the client's opt-in "Open Anyway"
// on a file past /api/file's cap. Streamed, never buffered, so a multi-GB file
// costs the server one read buffer; Content-Length lets the client draw a
// progress bar. The first 8 KB are sniffed the same way /api/file does, and a
// binary file is refused with 415 rather than streamed as text.
async function apiFileStream(res, params) {
  const abs = resolveSafe(params.get('path'));
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  let st;
  try {
    st = await fs.stat(abs);
  } catch (e) {
    return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e) });
  }
  if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
  const fh = await fs.open(abs, 'r');
  try {
    const head = Buffer.alloc(Math.min(st.size, 8192));
    await fh.read(head, 0, head.length, 0);
    if (looksBinary(head)) return sendJson(res, 415, { error: 'binary file', binary: true, size: st.size });
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(st.size),
      'x-content-type-options': 'nosniff',
      'x-mtime-ms': String(st.mtimeMs),
      'cache-control': 'no-store',
    });
    await sendFileBody(res, fh, st.size);
  } finally { await fh.close(); }
}

// Raw bytes with their real content type, so an <img> or <iframe> can show a
// file in place. /api/file answers JSON and /api/download forces a save
// dialog; neither can be pointed at by a media element. Only types in
// MEDIA_MIME are served: anything else would come back as HTML-sniffable
// bytes under the server's own origin. SVG is safe here because it is only
// ever loaded through <img>, where its scripts do not run. HEAD answers the
// same headers with no body; the preview polls it to notice a re-render.
const MEDIA_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

async function apiRaw(req, res, params) {
  const abs = resolveSafe(params.get('path'));
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  const type = MEDIA_MIME[path.extname(abs).toLowerCase()];
  if (!type) return sendJson(res, 415, { error: 'not a previewable media type' });
  let st;
  try {
    st = await fs.stat(abs);
  } catch (e) {
    return sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e.message ?? e) });
  }
  if (!st.isFile()) return sendJson(res, 400, { error: 'not a file' });
  const fh = req.method === 'HEAD' ? null : await fs.open(abs, 'r');
  res.writeHead(200, {
    'content-type': type,
    'content-length': String(st.size),
    'content-disposition': 'inline',
    'x-content-type-options': 'nosniff',
    'x-mtime-ms': String(st.mtimeMs),
    // The client busts the cache itself with ?v=<mtime>; no-store keeps a
    // re-rendered file from ever being answered out of the browser cache.
    'cache-control': 'no-store',
  });
  if (!fh) return res.end();
  try { await sendFileBody(res, fh, st.size); } finally { await fh.close(); }
}

// Copy-as-context: walk a file or directory and wrap every text file in
// <file src="relpath">…</file> blocks inside one <context> envelope —
// ported (raw variant only) from the mouse-word-highlight VS Code
// extension's copyFilesAsContext. src paths are relative to `base` (the
// workspace anchor) so pasted context matches what the explorer shows.
// Binary files (NUL in first 8KB), oversized files and vendored dirs are
// skipped and counted; the whole payload is capped at MAX_BODY.
const CONTEXT_SKIP_DIRS = new Set(['.git', 'node_modules']);
async function apiContext(res, params) {
  // Multi-select sends several path params; each may be a file or a dir.
  const rels = params.getAll('path');
  if (rels.length === 0) return sendJson(res, 400, { error: 'path required' });
  const targets = [];
  for (const rel of rels) {
    const abs = resolveSafe(rel);
    if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
    targets.push(abs);
  }
  const baseAbs = resolveSafe(params.get('base') ?? '.') ?? ROOT;
  // absolute=1 → src attributes carry the host filesystem path. The payload
  // is pasted into agent prompts that resolve files server-side, where a
  // workspace-relative path is ambiguous.
  const absolute = params.get('absolute') === '1';
  const files = [];
  const seen = new Set();
  let skipped = 0;
  const collect = async (p, top) => {
    let st;
    try { st = await fs.stat(p); } catch { skipped++; return; }
    if (st.isDirectory()) {
      if (p !== top && CONTEXT_SKIP_DIRS.has(path.basename(p))) { skipped++; return; }
      let entries;
      try { entries = await fs.readdir(p); } catch { skipped++; return; }
      entries.sort((a, b) => a.localeCompare(b));
      for (const name of entries) await collect(path.join(p, name), top);
    } else if (st.isFile()) {
      if (st.size > MAX_FILE) { skipped++; return; }
      if (seen.has(p)) return; // overlapping selections (dir + file inside it)
      seen.add(p);
      files.push(p);
    }
  };
  for (const abs of targets) await collect(abs, abs);
  const blocks = [];
  let total = 0;
  for (const p of files) {
    let buf;
    try { buf = await fs.readFile(p); } catch { skipped++; continue; }
    if (looksBinary(buf)) { skipped++; continue; }
    const src = absolute ? p : path.relative(baseAbs, p).split(path.sep).join('/');
    const block = `<file src="${src}">\n${buf.toString('utf8')}\n</file>`;
    total += block.length;
    if (total > MAX_BODY) return sendJson(res, 413, { error: `context exceeds ${MAX_BODY} bytes — select a smaller folder` });
    blocks.push(block);
  }
  if (blocks.length === 0) return sendJson(res, 200, { payload: '', files: 0, skipped });
  sendJson(res, 200, { payload: `<context>\n${blocks.join('\n')}\n</context>\n`, files: blocks.length, skipped });
}

// Publishing a temp file under its real name. rename() is the atomic form and
// stays the default, but some destinations cannot be replaced by a
// directory-entry swap at all — a bind-mounted file, a target on another
// filesystem — and there the destination inode has to survive the write, so
// its bytes are overwritten in place instead.
// The user settings file holds secrets, so every write leaves it owner-only.
async function commitTemp(tmp, abs) {
  const settings = userSettingsFile();
  const secret = [settings, await fs.realpath(settings).catch(() => settings)].includes(abs);
  if (secret) await fs.chmod(tmp, 0o600);
  // A symlinked destination is a pointer, and rename() replaces the pointer
  // rather than the bytes behind it: the edit lands on a path the user never
  // opened and the link is gone. Every writer publishes through here, so
  // resolving the final hop once keeps a linked file editable in place.
  try {
    if ((await fs.lstat(abs)).isSymbolicLink()) abs = await fs.realpath(abs);
  } catch {}
  try {
    return await fs.rename(tmp, abs);
  } catch (e) {
    if (!['EBUSY', 'EPERM', 'EXDEV'].includes(e?.code)) throw e;
  }
  await fs.copyFile(tmp, abs);
  if (secret) await fs.chmod(abs, 0o600).catch(() => {});
  await fs.rm(tmp, { force: true }).catch(() => {});
}

// Conditional write: the client sends the mtime it loaded the file at.
// If the disk copy is newer (someone else wrote it), respond 409 with the
// disk content so the client can show the VS Code-style conflict prompt.
async function apiFilePut(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch (e) {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const { path: rel, content, baseMtimeMs, createDirs } = body ?? {};
  if (typeof rel !== 'string' || typeof content !== 'string') {
    return sendJson(res, 400, { error: 'path and content required' });
  }
  const abs = resolveSafe(rel);
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  const refused = await moveRefusal(abs);
  if (refused) return sendRefusal(res, refused);
  try {
    const st = await fs.stat(abs).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (st && typeof baseMtimeMs === 'number' && st.mtimeMs > baseMtimeMs + 0.5) {
      const buf = await fs.readFile(abs);
      return sendJson(res, 409, {
        conflict: true,
        mtimeMs: st.mtimeMs,
        content: looksBinary(buf) ? null : buf.toString('utf8'),
      });
    }
    // Save As can type a path whose folders don't exist yet — opt-in mkdir -p
    // so the modal needs no separate mkdir round-trip.
    if (createDirs) await fs.mkdir(path.dirname(abs), { recursive: true });
    // Atomic-ish write: temp file + rename, same dir so rename stays atomic.
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-tmp-${process.pid}`);
    try {
      await fs.writeFile(tmp, content, 'utf8');
      await commitTemp(tmp, abs);
    } catch (e) {
      // Otherwise a save that failed halfway leaves its scratch dotfile sitting
      // beside the file the user was editing, forever.
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    for (const m of dbtManagers.values()) m.fileSaved(abs); // reparse dbt on save when its engine is running
    const st2 = await fs.stat(abs);
    sendJson(res, 200, { mtimeMs: st2.mtimeMs, size: st2.size });
    if (exerciseDirOf(abs)) progressSync.saved();
    lspSettingsFileSaved(abs);
    void lspScriptFileSaved(abs).catch((e) => console.error(`script environment: ${e.message}`));
    if (abs === settingsFile()) broadcastEvent({ t: 'settings' });
  } catch (e) {
    if (e.code === 'ENOENT' && !existsSync(path.dirname(abs))) {
      return sendJson(res, 404, { error: `its folder is no longer there (${toClientPath(path.dirname(abs))}). Your text is still in this tab, not on disk. Copy it, or use Save As to put it somewhere else.` });
    }
    sendJson(res, 500, { error: String(e.message ?? e) });
  }
}

// --- upload (drop files into the explorer) ----------------------------------
//   GET  /api/exists?path=<rel>&path=<rel>  → which of these are already there
//   POST /api/upload   (x-gmd-path: <urlencoded rel>)  → body streamed to disk
// The overwrite question is answered once, before any bytes move: a drop of
// forty files must not mean forty prompts, and a 409 partway through means the
// client already pushed a whole file to learn it was not wanted.
async function apiExists(res, params) {
  const rels = params.getAll('path').filter((p) => typeof p === 'string' && p.length);
  const existing = [];
  for (const rel of rels) {
    const abs = resolveSafe(rel);
    if (!abs) continue;
    // Echoed back verbatim: a normalised form would not match the entries the
    // client is holding, and it is comparing strings.
    if (await fs.stat(abs).then(() => true, () => false)) existing.push(rel);
  }
  sendJson(res, 200, { existing });
}

let uploadSeq = 0;

// One file per request, body straight to disk. This is the one endpoint that
// can be handed a gigabyte, so nothing buffers it — which also means no
// multipart parser, and the destination rides in a header instead.
async function apiUpload(req, res) {
  let rel;
  try {
    rel = decodeURIComponent(String(req.headers['x-gmd-path'] ?? ''));
  } catch {
    return sendJson(res, 400, { error: 'malformed x-gmd-path' });
  }
  if (!rel) return sendJson(res, 400, { error: 'x-gmd-path required' });
  const abs = resolveSafe(rel);
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  const refused = await moveRefusal(abs);
  if (refused) return sendRefusal(res, refused);
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-up-${process.pid}-${uploadSeq++}`);
  try {
    const st = await fs.stat(abs).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (st?.isDirectory()) return sendJson(res, 400, { error: `a folder already lives at ${rel}` });
    // A dropped folder arrives as a flat list of nested paths, so the parents
    // are made on the way in rather than in a round-trip per level.
    await fs.mkdir(path.dirname(abs), { recursive: true });
    // Temp file then rename, same directory: a half-uploaded file never
    // appears under the name something else may already be reading.
    await pipeline(req, createWriteStream(tmp));
    await commitTemp(tmp, abs);
    fileListCache.clear();
    const st2 = await fs.stat(abs);
    sendJson(res, 200, { path: toClientPath(abs), size: st2.size, mtimeMs: st2.mtimeMs });
  } catch (e) {
    // Otherwise an aborted upload leaves a dotfile in the tree nobody asked for.
    await fs.rm(tmp, { force: true }).catch(() => {});
    sendJson(res, 500, { error: String(e?.message ?? e) });
  }
}

// --- download (raw file / zip) ----------------------------------------------
//   GET /api/download?path=<rel>&path=<rel>&base=<rel>
// One plain file streams as itself; anything else (a folder, or a multi-select)
// is packed into a zip written straight to the socket. The archive is built by
// hand because the server is deliberately dependency-free — a zip is a header,
// the bytes, and a table of contents, and node:zlib already supplies the only
// hard part.

// No ZIP64 record is written, so these are the format's own ceilings rather
// than arbitrary policy.
const ZIP_MAX_ENTRIES = 65535;
const ZIP_MAX_TOTAL = 2 * 1024 * 1024 * 1024;

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

// zlib.crc32 landed in Node 20.15 / 22.2; the table above keeps older runtimes
// producing valid archives instead of silently corrupt ones.
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf);
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Zip timestamps are MS-DOS: an epoch of 1980 and two-second resolution.
function dosStamp(d) {
  const y = d.getFullYear();
  if (y < 1980) return { time: 0, date: 0x21 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function zipLocal(name, m) {
  const n = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(30 + n.length);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6); // names are UTF-8
  h.writeUInt16LE(m.method, 8);
  h.writeUInt16LE(m.time, 10);
  h.writeUInt16LE(m.date, 12);
  h.writeUInt32LE(m.crc, 14);
  h.writeUInt32LE(m.csize, 18);
  h.writeUInt32LE(m.usize, 22);
  h.writeUInt16LE(n.length, 26);
  h.writeUInt16LE(0, 28);
  n.copy(h, 30);
  return h;
}

function zipCentral(name, m) {
  const n = Buffer.from(name, 'utf8');
  const h = Buffer.alloc(46 + n.length);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(m.method, 10);
  h.writeUInt16LE(m.time, 12);
  h.writeUInt16LE(m.date, 14);
  h.writeUInt32LE(m.crc, 16);
  h.writeUInt32LE(m.csize, 20);
  h.writeUInt32LE(m.usize, 24);
  h.writeUInt16LE(n.length, 28);
  h.writeUInt16LE(0, 30);
  h.writeUInt16LE(0, 32);
  h.writeUInt16LE(0, 34);
  h.writeUInt16LE(0, 36);
  // High word = unix mode, low bit 0x10 = the MS-DOS directory flag, so both
  // unzip families see a folder as a folder.
  h.writeUInt32LE(m.dir ? 0x41ed0010 : 0x81a40000, 38);
  h.writeUInt32LE(m.offset, 42);
  n.copy(h, 46);
  return h;
}

// A non-ASCII name has no portable home in the plain `filename`, so send a
// stripped copy for old clients plus the RFC 5987 form everything modern reads.
function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function apiDownload(res, params) {
  const rels = params.getAll('path');
  if (!rels.length) return sendJson(res, 400, { error: 'path required' });
  const targets = [];
  for (const rel of rels) {
    const abs = resolveSafe(rel);
    if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
    let st;
    try { st = await fs.lstat(abs); } catch { return sendJson(res, 404, { error: `not found: ${rel}` }); }
    // What the tree handed over is a folder or a file to the person who
    // clicked it, even when the entry itself is a link. Only links met
    // *during* the walk stay unfollowed, so the loop and out-of-workspace
    // guards below still hold. The selected name is kept either way, so the
    // archive is still called after the thing that was selected.
    const name = path.basename(abs) || 'root';
    if (st.isSymbolicLink()) {
      let real;
      try { real = await fs.realpath(abs); st = await fs.stat(real); }
      catch { return sendJson(res, 404, { error: `broken link: ${rel}` }); }
      targets.push({ abs: real, st, name });
      continue;
    }
    targets.push({ abs, st, name });
  }

  // Zipping a lone file would only make the user unpack it again.
  if (targets.length === 1 && targets[0].st.isFile()) {
    const { abs, st, name } = targets[0];
    const fh = await fs.open(abs, 'r');
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': String(st.size),
      'content-disposition': contentDisposition(name),
      'cache-control': 'no-store',
    });
    try { await sendFileBody(res, fh, st.size); } finally { await fh.close(); }
    return;
  }

  // Walk before writing: a selection the format cannot express has to fail as
  // JSON, while there are still no archive bytes on the wire to contradict.
  const entries = [];
  let total = 0;
  const walk = async (abs, name) => {
    let st;
    try { st = await fs.lstat(abs); } catch { return; }
    // Symlinks are never followed: they invite walk loops and can point clean
    // out of the workspace.
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      entries.push({ abs, name: `${name}/`, st, dir: true });
      let kids;
      try { kids = await fs.readdir(abs); } catch { return; }
      kids.sort((a, b) => a.localeCompare(b));
      for (const k of kids) await walk(path.join(abs, k), `${name}/${k}`);
    } else if (st.isFile()) {
      total += st.size;
      entries.push({ abs, name, st, dir: false });
    }
  };
  for (const t of targets) await walk(t.abs, t.name);

  if (!entries.length) return sendJson(res, 404, { error: 'nothing to download' });
  if (entries.length > ZIP_MAX_ENTRIES) {
    return sendJson(res, 413, { error: `${entries.length} entries exceeds the ${ZIP_MAX_ENTRIES}-entry zip limit` });
  }
  if (total > ZIP_MAX_TOTAL) {
    return sendJson(res, 413, {
      error: `selection is ${Math.round(total / 1e6)} MB, over the ${Math.round(ZIP_MAX_TOTAL / 1e6)} MB download limit`,
    });
  }

  const baseAbs = resolveSafe(params.get('base') ?? '.') ?? ROOT;
  const zipName = targets.length === 1
    ? `${targets[0].name || 'workspace'}.zip`
    : `${path.basename(baseAbs) || 'workspace'}-files.zip`;
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': contentDisposition(zipName),
    'cache-control': 'no-store',
    // The archive is chunked, so the only size knowable up front is what the
    // walk measured. The client shows it as an estimate and uses it to decide
    // whether a selection is worth cancelling.
    'x-gmd-bytes': String(total),
    'x-gmd-entries': String(entries.length),
  });

  // Await each write so a slow client throttles the walk instead of the whole
  // archive piling up in the socket buffer.
  const write = (buf) => new Promise((resolve, reject) => { res.write(buf, (e) => (e ? reject(e) : resolve())); });
  const central = [];
  let offset = 0;
  try {
    for (const e of entries) {
      const stamp = dosStamp(e.st.mtime);
      let body = Buffer.alloc(0);
      let meta;
      if (e.dir) {
        meta = { method: 0, crc: 0, csize: 0, usize: 0, dir: true, offset, ...stamp };
      } else {
        const raw = await fs.readFile(e.abs);
        const packed = zlib.deflateRawSync(raw);
        // Already-compressed assets grow under deflate, so store those verbatim.
        const store = packed.length >= raw.length;
        body = store ? raw : packed;
        meta = {
          method: store ? 0 : 8,
          crc: crc32(raw),
          csize: body.length,
          usize: raw.length,
          dir: false,
          offset,
          ...stamp,
        };
      }
      const local = zipLocal(e.name, meta);
      await write(local);
      if (body.length) await write(body);
      central.push(zipCentral(e.name, meta));
      offset += local.length + body.length;
    }
    const cd = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    await write(cd);
    await write(eocd);
    res.end();
  } catch {
    // The headers are long gone, so a truncated archive the browser refuses is
    // the only honest signal left — cut the socket rather than end it cleanly.
    res.destroy();
  }
}

// --- quick open (fuzzy file list) ------------------------------------------
//   GET /api/quickopen?q=<query>&path=<base>
//   → {files:[{path}], truncated}
// One `rg --files` per base, cached briefly so a keystroke burst does not
// rescan the tree. Fuzzy subsequence rank server-side, top 50 back.
const QUICKOPEN_CAP = 50;
const FILELIST_TTL = 10_000;
const FILELIST_CAP = 50_000;
const fileListCache = new Map(); // baseAbs (+ '\0ignored') → {at, files, truncated}

// withIgnored: the folder picker's listing, which must offer gitignored folders
// too (tmp/ holding an agent's work is exactly what gets opened as a
// workspace). Git rules are lifted as in search with ignored=1, and the same
// heavy folders stay out so it costs about what the plain listing does.
async function listFiles(baseAbs, withIgnored = false) {
  const key = withIgnored ? baseAbs + '\0ignored' : baseAbs;
  const hit = fileListCache.get(key);
  if (hit && Date.now() - hit.at < FILELIST_TTL) return hit;
  const ownRules = await wsIgnoredByParent(baseAbs);
  return new Promise((resolve) => {
    // --follow: a symlinked directory is part of the workspace the same way
    // the explorer now treats it as one, so quick open must see through it.
    const args = ['--files', '--follow'];
    // The workspace root is the ignore boundary (wsIgnoredByParent).
    if (ownRules) args.push('--no-ignore-parent');
    if (withIgnored) {
      args.push('--no-ignore-vcs');
      for (const d of IGNORED_HEAVY_DIRS) args.push('--glob', `!**/${d}/**`);
    }
    const child = spawn(rgBin || 'rg', args, { cwd: baseAbs });
    let buf = '';
    let truncated = false;
    // A missing rg used to resolve to an empty list with no error, so quick
    // open just silently found nothing. Carry the reason to the client.
    let error = '';
    const done = () => {
      const files = buf.split('\n').filter(Boolean);
      if (files.length > FILELIST_CAP) { files.length = FILELIST_CAP; truncated = true; }
      const entry = { at: Date.now(), files, truncated, error };
      fileListCache.set(key, entry);
      resolve(entry);
    };
    child.stdout.on('data', (d) => {
      if (buf.length < 8 * 1024 * 1024) buf += d;
      else truncated = true;
    });
    child.on('error', (e) => {
      error = e.code === 'ENOENT' ? 'ripgrep (rg) not found on PATH' : String(e.message ?? e);
      done();
    });
    child.on('close', done);
  });
}

// Subsequence fuzzy match. Word-boundary and streak hits rank up, a basename
// substring is a strong signal, shorter paths break ties.
function fuzzyRank(q, p) {
  const lq = q.toLowerCase();
  const lp = p.toLowerCase();
  let qi = 0, score = 0, streak = 0, last = -2;
  for (let i = 0; i < lp.length && qi < lq.length; i++) {
    if (lp[i] !== lq[qi]) continue;
    streak = i === last + 1 ? streak + 1 : 1;
    const boundary = i === 0 || '/.-_'.includes(lp[i - 1]);
    score += 1 + streak * 2 + (boundary ? 8 : 0);
    last = i;
    qi++;
  }
  if (qi < lq.length) return -1;
  if (lp.slice(lp.lastIndexOf('/') + 1).includes(lq)) score += 30;
  return score - p.length * 0.01;
}

// Explorer delete. Repeatable ?path= — one call handles a whole multi-select.
// Every path is re-resolved through resolveSafe (a client is never trusted to
// stay inside the workspace) and the workspace root itself is never removable.
async function apiDeleteEntry(res, params) {
  const rels = params.getAll('path').filter((p) => typeof p === 'string' && p.length);
  if (!rels.length) return sendJson(res, 400, { error: 'path required' });
  const deleted = [];
  const errors = [];
  for (const rel of rels) {
    const abs = resolveSafe(rel);
    if (!abs) { errors.push({ path: rel, error: 'path escapes root' }); continue; }
    if (abs === ROOT) { errors.push({ path: rel, error: 'refusing to delete the workspace root' }); continue; }
    const refused = await moveRefusal(abs, { whole: true });
    if (refused) { errors.push({ path: rel, ...refused }); continue; }
    try {
      await fs.rm(abs, { recursive: true });
      deleted.push(rel);
    } catch (e) {
      errors.push({ path: rel, error: String(e?.message ?? e) });
    }
  }
  // The quick-open file list is now stale for every base it was cached under.
  fileListCache.clear();
  sendJson(res, 200, { deleted, errors });
}

// Explorer create. One entry per call, because the draft row in the tree names
// a single thing at a time. Existence is checked before the write rather than
// relying on mkdir's EEXIST, which recursive:true never raises.
async function apiCreateEntry(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const rel = typeof body.path === 'string' ? body.path : '';
  const type = body.type === 'dir' ? 'dir' : 'file';
  if (!rel) return sendJson(res, 400, { error: 'path required' });
  const abs = resolveSafe(rel);
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  try {
    await fs.stat(abs);
    return sendJson(res, 409, { error: 'already exists' });
  } catch {
    // ENOENT is the happy path here.
  }
  const refused = await moveRefusal(abs);
  if (refused) return sendRefusal(res, refused);
  try {
    if (type === 'dir') {
      await fs.mkdir(abs, { recursive: true });
    } else {
      // A name typed as a/b/c.txt creates the intermediate folders too, the
      // same way the quick-open path field already behaves.
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const fh = await fs.open(abs, 'wx');
      await fh.close();
    }
  } catch (e) {
    return sendJson(res, e?.code === 'EEXIST' ? 409 : 500, { error: String(e?.message ?? e) });
  }
  fileListCache.clear();
  sendJson(res, 200, { path: toClientPath(abs), type });
}

// Rename and drag-move share one route: a rename is a move whose parent does
// not change. Per-item errors, so a partial multi-move still tells the client
// exactly which paths landed and which did not.
async function apiMoveEntry(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const moves = Array.isArray(body.moves) ? body.moves : [];
  if (!moves.length) return sendJson(res, 400, { error: 'moves required' });
  const moved = [];
  const errors = [];
  for (const m of moves) {
    const from = typeof m?.from === 'string' ? m.from : '';
    const to = typeof m?.to === 'string' ? m.to : '';
    if (!from || !to) { errors.push({ from, to, error: 'from and to are both required' }); continue; }
    const src = resolveSafe(from);
    const dst = resolveSafe(to);
    if (!src || !dst) { errors.push({ from, to, error: 'path escapes root' }); continue; }
    if (src === ROOT) { errors.push({ from, to, error: 'refusing to move the workspace root' }); continue; }
    if (src === dst) { errors.push({ from, to, error: 'source and destination are the same' }); continue; }
    // Dropping a folder inside its own subtree would detach everything below
    // it. rename() reports EINVAL for some of these but not all, so the guard
    // is explicit rather than inherited.
    if (dst.startsWith(src + path.sep)) { errors.push({ from, to, error: 'cannot move a folder into itself' }); continue; }
    const refused = await moveRefusal(src, { whole: true }) ?? await moveRefusal(dst);
    if (refused) { errors.push({ from, to, ...refused }); continue; }
    try {
      // rename() replaces an existing destination file silently, which for a
      // drag gesture means data loss with no undo. Refuse instead.
      let clash = false;
      try { await fs.stat(dst); clash = true; } catch { /* free */ }
      if (clash) { errors.push({ from, to, error: 'destination already exists' }); continue; }
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.rename(src, dst);
      moved.push({ from, to: toClientPath(dst) });
    } catch (e) {
      errors.push({ from, to, error: String(e?.message ?? e) });
    }
  }
  fileListCache.clear();
  sendJson(res, 200, { moved, errors });
}

// "report.md" -> "report copy.md" -> "report copy 2.md", the same ladder a
// desktop file manager walks. A leading dot is the whole name (.gitignore),
// not an extension, so only an inner dot splits.
async function freeName(abs) {
  try { await fs.stat(abs); } catch { return abs; }
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (let n = 1; n < 500; n++) {
    const cand = path.join(dir, n === 1 ? `${stem} copy${ext}` : `${stem} copy ${n}${ext}`);
    try { await fs.stat(cand); } catch { return cand; }
  }
  throw new Error('too many copies of that name');
}

// Explorer paste after a copy. Unlike a move, landing on a taken name is the
// common gesture rather than a mistake — pasting into the folder you copied
// from has to mean something — so the server picks the first free variant
// instead of refusing, and reports back where each item actually landed.
async function apiCopyEntry(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const copies = Array.isArray(body.copies) ? body.copies : [];
  if (!copies.length) return sendJson(res, 400, { error: 'copies required' });
  const copied = [];
  const errors = [];
  for (const c of copies) {
    const from = typeof c?.from === 'string' ? c.from : '';
    const to = typeof c?.to === 'string' ? c.to : '';
    if (!from || !to) { errors.push({ from, to, error: 'from and to are both required' }); continue; }
    const src = resolveSafe(from);
    let dst = resolveSafe(to);
    if (!src || !dst) { errors.push({ from, to, error: 'path escapes root' }); continue; }
    const refused = await moveRefusal(src, { whole: true }) ?? await moveRefusal(dst);
    if (refused) { errors.push({ from, to, ...refused }); continue; }
    try {
      // The free name is picked before the containment check, not after:
      // pasting something back where it came from is the duplicate gesture,
      // and "dest copy" is no longer inside "dest".
      dst = await freeName(dst);
      // What is left is a folder pasted into its own subtree, which would
      // recurse until the disk filled.
      if (dst.startsWith(src + path.sep)) { errors.push({ from, to, error: 'cannot copy a folder into itself' }); continue; }
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.cp(src, dst, { recursive: true, errorOnExist: true, force: false });
      copied.push({ from, to: toClientPath(dst) });
    } catch (e) {
      errors.push({ from, to, error: String(e?.message ?? e) });
    }
  }
  fileListCache.clear();
  sendJson(res, 200, { copied, errors });
}

async function apiQuickOpen(res, params) {
  const baseAbs = resolveSafe(params.get('path') || '.');
  if (!baseAbs) return sendJson(res, 400, { error: 'path escapes root' });
  const q = (params.get('q') ?? '').trim();
  const { files, truncated, error } = await listFiles(baseAbs, params.get('dirs') === '1');
  if (error) return sendJson(res, 200, { files: [], truncated: false, error });
  // dirs=1 -> the command palette's folder picker. The directory set is derived
  // from the already-cached `rg --files` listing (every ancestor of every file,
  // deduped) so folder search costs no extra process spawn.
  let pool = files;
  if (params.get('dirs') === '1') {
    const dirs = new Set(['.']);
    for (const f of files) {
      let i = f.lastIndexOf('/');
      while (i > 0) {
        dirs.add(f.slice(0, i));
        i = f.lastIndexOf('/', i - 1);
      }
    }
    pool = [...dirs].sort();
  }
  let out;
  if (!q) {
    out = pool.slice(0, QUICKOPEN_CAP);
  } else {
    const ranked = [];
    for (const p of pool) {
      const s = fuzzyRank(q, p);
      if (s >= 0) ranked.push([s, p]);
    }
    ranked.sort((a, b) => b[0] - a[0]);
    out = ranked.slice(0, QUICKOPEN_CAP).map((r) => r[1]);
  }
  sendJson(res, 200, { files: out.map((p) => ({ path: p })), truncated });
}

// --- ports + forwarding ----------------------------------------------------
// GET /api/ports → {ports:[n]} — LISTEN sockets parsed from /proc/net/tcp{,6}
// (Linux; other platforms return an empty list and the UI falls back to
// manual entry). The server's own port is excluded.
// --- version / self-upgrade ------------------------------------------------

// Literal, never from the request. This endpoint sits behind the same token as
// everything else, and a client-supplied package spec would turn that token
// into arbitrary code execution.
const PKG = '@luutuankiet/gh-md-editor';

// An npx or global install lands under a node_modules directory; a git
// checkout never does. That distinction is the only thing standing between a
// click in the browser and npm's published build overwriting a working copy.
const PUBLISHED_TREE = __dirname.includes(`${path.sep}node_modules${path.sep}`);
const CACHE_HOME = process.env.GH_MD_EDITOR_HOME || path.join(os.homedir(), '.cache', 'gh-md-editor');
const UPGRADE_LOG = path.join(CACHE_HOME, 'logs', 'upgrade.log');

// Reported by GET /api/version so the badge can explain itself, and enforced
// again by POST /api/upgrade so a stale client cannot talk its way past it.
function upgradeBlocker() {
  if (IS_DEMO) return 'this is a practice space; upgrade from your own.';
  if (!PUBLISHED_TREE) {
    return 'running from a source checkout — upgrading would replace it with the published build. Use git.';
  }
  if (tunnel) {
    return 'this server is tunnelled — a restart mints a fresh public url and auth token, so this page could never reconnect. Upgrade from a terminal.';
  }
  return null;
}

// What npm currently publishes, which is the only thing that makes "upgrade"
// a meaningful word. Cached, because the badge asks on every page load and a
// registry round-trip per load is rude — but not for long, so a release cut
// mid-session still shows up. A failed lookup returns null rather than
// throwing: an offline host should still get a version badge, and the
// pre-existing permissive answer is the honest one when the registry cannot
// be reached.
const LATEST_TTL_MS = 15 * 60_000;
let latestSeen = { version: null, at: 0 };

async function latestPublished() {
  if (latestSeen.version && Date.now() - latestSeen.at < LATEST_TTL_MS) return latestSeen.version;
  try {
    // Plain accept: npm's abbreviated-metadata type is only understood on the
    // packument, and asking for it here answers 200 with an empty body.
    const r = await fetch(`https://registry.npmjs.org/${PKG}/latest`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j?.version) return null;
    latestSeen = { version: j.version, at: Date.now() };
    return j.version;
  } catch {
    return null;
  }
}

async function apiVersion(res) {
  const blocker = upgradeBlocker();
  const latest = blocker ? null : await latestPublished();
  // Offering an upgrade to the version already running is the click that
  // wastes a restart and takes every live terminal session with it — and then
  // reports success, because the restart genuinely happened. Being on the
  // latest release is not a blocker, though: `upgrade --force` from a
  // terminal still reinstalls deliberately.
  const current = latest !== null && latest === VERSION;
  sendJson(res, 200, {
    version: VERSION,
    pkg: PKG,
    port,
    latest,
    upgradable: !blocker && !current,
    reason: blocker ?? (current ? `already on the latest release (${VERSION})` : null),
    log: UPGRADE_LOG,
  });
}

// A server cannot upgrade itself in-process: it is running the old code, and
// the npx fetch that downloads the new code IS the upgrade. So the work goes
// to a detached child that outlives this process — the same manoeuvre the cli
// performs when `upgrade` is typed into a terminal owned by the server it is
// about to kill. spawn() calls setsid(), so the runner escapes both the
// process-group kill and the session sweep that are about to land here.
// Clearing GMD_PORT marks it as already-handed-off so it cannot bounce the
// work onwards again.
//
// --force because there is no staleness check: without it a server already on
// the latest release is skipped, comes back never, and the caller waits out
// its whole timeout for a no-op. A restart is the honest outcome of a click.
//
// Live terminal sessions die with the old process. Deliberately unprompted —
// same posture as the cli, which reports them afterwards rather than asking.
function apiUpgrade(res) {
  const blocker = upgradeBlocker();
  if (blocker) return sendJson(res, 409, { error: blocker });

  let fd;
  try {
    mkdirSync(path.dirname(UPGRADE_LOG), { recursive: true, mode: 0o700 });
    fd = openSync(UPGRADE_LOG, 'a', 0o600);
  } catch (e) {
    return sendJson(res, 500, { error: `cannot open ${UPGRADE_LOG}: ${String(e?.message ?? e)}` });
  }

  // npx ships beside the node binary running this. Falling back to PATH covers
  // the shim-based installs (volta, asdf) that put the two elsewhere.
  const sibling = path.join(path.dirname(process.execPath), 'npx');
  let bin = 'npx';
  try { if (statSync(sibling).isFile()) bin = sibling; } catch { /* PATH it is */ }

  const child = spawn(bin, ['-y', `${PKG}@latest`, 'upgrade', '--runner', '--force', '--port', String(port)], {
    cwd: os.homedir(),
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, GMD_PORT: '', GMD_TERM_ID: '', npm_config_yes: 'true' },
  });
  child.on('error', (e) => console.error(`upgrade: could not spawn ${bin} — ${e.message}`));
  child.unref();
  closeSync(fd);

  console.log(`upgrade requested from the editor — detached runner pid ${child.pid}, log ${UPGRADE_LOG}`);
  sendJson(res, 202, { from: VERSION, pid: child.pid, log: UPGRADE_LOG });
}

async function apiPorts(res) {
  const ports = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt;
    try { txt = await fs.readFile(f, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4 || cols[3] !== '0A') continue; // 0A = LISTEN
      const p = parseInt(cols[1].split(':').pop(), 16);
      if (p && p !== port) ports.add(p);
    }
  }
  sendJson(res, 200, { ports: [...ports].sort((a, b) => a - b) });
}

// /proxy/<port>/rest → 127.0.0.1:<port>/rest — HTTP and WebSocket both, so a
// dev server started in the integrated terminal is reachable through this
// server from anywhere the editor is. Same trust model as everything else:
// permissive by default, gated by --auth when enabled. Every upstream
// connection is tied to its client request/socket and destroyed with it —
// no strays.
function parseProxyPath(pathname) {
  const m = /^\/proxy\/(\d{1,5})(\/.*)?$/.exec(pathname);
  if (!m) return null;
  const p = Number(m[1]);
  if (!p || p > 65535) return null;
  return { port: p, rest: m[2] ?? null };
}

function proxyHttp(req, res, target, url) {
  const headers = { ...req.headers };
  delete headers.host;
  const up = http.request(
    { host: '127.0.0.1', port: target.port, path: target.rest + url.search, method: req.method, headers },
    (ur) => {
      res.writeHead(ur.statusCode ?? 502, ur.headers);
      ur.pipe(res);
    },
  );
  up.on('error', (e) => {
    if (!res.headersSent) sendJson(res, 502, { error: `127.0.0.1:${target.port} — ${e.code ?? e.message}` });
    else res.destroy();
  });
  req.pipe(up);
  res.on('close', () => up.destroy());
}

function proxyUpgrade(req, socket, head, target, url) {
  const up = net.connect(target.port, '127.0.0.1', () => {
    let raw = `${req.method} ${target.rest}${url.search} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    up.write(raw + '\r\n');
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
  up.on('close', () => socket.destroy());
  socket.on('close', () => up.destroy());
}

// --- static client ---------------------------------------------------------

// Vite emits every asset under /assets/ with a content hash in its name, so the
// URL changes whenever the bytes do. That is the one case where a year-long
// immutable cache is safe — and it is what turns a reload on a slow link into
// no transfer at all. index.html carries those hashed URLs, so it must always
// be revalidated or a deploy would never reach an already-open tab.
function cacheControlFor(urlPath) {
  return urlPath.startsWith('/assets/')
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
}

// Only text-shaped assets have sidecars; see scripts/precompress.mjs.
const PRECOMPRESSED = new Set(['.js', '.css', '.html', '.svg', '.json', '.map', '.txt', '.ico']);

// Serve a sidecar the client admits it can decode, brotli first. Falls through
// to the plain file when no sidecar exists, so a dist built without the
// precompress step still serves correctly.
async function encodedVariant(abs, accept) {
  if (!PRECOMPRESSED.has(path.extname(abs))) return null;
  for (const [enc, suffix] of [['br', '.br'], ['gzip', '.gz']]) {
    if (!accept.includes(enc)) continue;
    try {
      const st = await fs.stat(abs + suffix);
      return { file: abs + suffix, enc, size: st.size };
    } catch { /* no sidecar for this one */ }
  }
  return null;
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  const abs = path.resolve(DIST, '.' + rel);
  if (!abs.startsWith(DIST)) {
    res.writeHead(400);
    return res.end('bad path');
  }
  const accept = String(req.headers['accept-encoding'] ?? '');
  try {
    const st = await fs.stat(abs);
    // Tagged from the ORIGINAL's size and mtime, never the sidecar's: the two
    // are interchangeable representations, and tagging them apart would make a
    // client that switches encodings refetch for nothing.
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = {
      'content-type': MIME[path.extname(abs)] ?? 'application/octet-stream',
      'cache-control': cacheControlFor(urlPath),
      etag,
      // A shared cache keyed on URL alone would hand a brotli body to a client
      // that never asked for one.
      vary: 'accept-encoding',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const variant = await encodedVariant(abs, accept);
    if (variant) {
      const buf = await fs.readFile(variant.file);
      res.writeHead(200, { ...headers, 'content-encoding': variant.enc, 'content-length': String(buf.length) });
      return res.end(buf);
    }
    const buf = await fs.readFile(abs);
    res.writeHead(200, { ...headers, 'content-length': String(buf.length) });
    res.end(buf);
  } catch {
    // SPA fallback → index.html; if the dist doesn't exist at all, hint dev flow.
    try {
      const buf = await fs.readFile(path.join(DIST, 'index.html'));
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      res.end(buf);
    } catch {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('client bundle not built — run `npm run build:server`, or use the vite dev server (`npm run dev:server`) which proxies /api here');
    }
  }
}

// --- server ----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  if (DEMO?.handle(req, res)) return;
  const url = new URL(req.url, `http://${req.headers.host}`);
  // Tunnel hygiene: the auth token can ride in the URL — never leak it via Referer.
  res.setHeader('referrer-policy', 'no-referrer');
  // The only route without sign-in: it takes nothing from the caller and gives nothing back.
  if (url.pathname === '/api/pomodoro/look' && req.method === 'POST') return pomodoro.look(res);
  if (!authorized(req, url)) {
    if (isPageLoad(req, url)) {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(SIGN_IN_PAGE);
    }
    return sendJson(res, 401, { error: 'auth token required (--auth is enabled); open /?token=<token>' });
  }
  // Null on an ordinary server: the guide exists in the practice space only.
  if (url.pathname === '/api/walkthrough') {
    if (!DEMO || req.method === 'GET') return sendJson(res, 200, DEMO?.walkthrough() ?? null);
    try { return sendJson(res, 200, DEMO.walkthrough(JSON.parse(String(await readBody(req))))); } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  if (auth) {
    const signsIn = url.pathname === '/api/sign-in' && req.method === 'POST';
    // Later fetches and websockets authenticate by cookie; a page load renews it.
    if (signsIn || isPageLoad(req, url) || url.searchParams.get('token') === auth) rememberSignIn(res);
    if (signsIn) return sendJson(res, 200, { ok: true });
    if (isPageLoad(req, url) && url.searchParams.has('token')) {
      url.searchParams.delete('token');
      // One leading slash only: //name would send the browser to another site.
      res.writeHead(302, { location: url.pathname.replace(/^\/+/, '/') + url.search, 'cache-control': 'no-store' });
      return res.end();
    }
  }
  try {
    const movedPage = isPageLoad(req, url) ? await movedWorkspaceUrl(url) : null;
    if (movedPage) {
      res.writeHead(302, { location: movedPage, 'cache-control': 'no-store' });
      return res.end();
    }
    if (url.pathname === '/api/root' && req.method === 'GET') return await apiRoot(res);
    if (url.pathname === '/api/tree' && req.method === 'GET') return await apiTree(res, url.searchParams);
    if (url.pathname === '/api/browse' && req.method === 'GET') return await apiBrowse(res, url.searchParams);
    if (url.pathname === '/api/file' && req.method === 'GET') return await apiFileGet(res, url.searchParams);
    if (url.pathname === '/api/file' && req.method === 'PUT') return await apiFilePut(req, res);
    if (url.pathname === '/api/file/stream' && req.method === 'GET') return await apiFileStream(res, url.searchParams);
    if (url.pathname === '/api/raw' && (req.method === 'GET' || req.method === 'HEAD')) return await apiRaw(req, res, url.searchParams);
    if (url.pathname === '/api/exists' && req.method === 'GET') return await apiExists(res, url.searchParams);
    if (url.pathname === '/api/upload' && req.method === 'POST') return await apiUpload(req, res);
    if (url.pathname === '/api/search' && req.method === 'GET') return await apiSearch(req, res, url.searchParams);
    if (url.pathname === '/api/replace' && req.method === 'POST') return await apiReplace(req, res);
    if (url.pathname === '/api/edit-lines' && req.method === 'POST') return await apiEditLines(req, res);
    if (url.pathname === '/api/defs' && req.method === 'GET') return await apiDefs(req, res, url.searchParams);
    if (url.pathname === '/api/resolveimport' && req.method === 'GET') return await apiResolveImport(res, url.searchParams);
    if (url.pathname === '/api/context' && req.method === 'GET') return await apiContext(res, url.searchParams);
    if (url.pathname === '/api/download' && req.method === 'GET') return await apiDownload(res, url.searchParams);
    if (url.pathname === '/api/git/repos' && req.method === 'GET') return await gitReader.run(res, () => apiGitRepos(res, url.searchParams));
    if (url.pathname === '/api/git/status' && req.method === 'GET') return await gitReader.run(res, () => apiGitStatus(res, url.searchParams));
    if (url.pathname === '/api/git/diff' && req.method === 'GET') return await gitReader.run(res, () => apiGitDiff(res, url.searchParams));
    if (url.pathname === '/api/diff/compare' && req.method === 'POST') return await apiDiffCompare(req, res);
    if (url.pathname === '/api/diff/apply' && req.method === 'POST') return await apiDiffApply(req, res);
    if (url.pathname === '/api/git/refs' && req.method === 'GET') return await gitReader.run(res, () => apiGitRefs(res, url.searchParams));
    // POST carries the same fields in the body: hundreds of ticked branches do
    // not fit in a URL.
    if (url.pathname === '/api/git/log' && req.method === 'POST') {
      const form = new URLSearchParams(String(await readBody(req)));
      return await gitReader.run(res, () => apiGitLog(res, form));
    }
    if (url.pathname === '/api/git/log' && req.method === 'GET') return await gitReader.run(res, () => apiGitLog(res, url.searchParams));
    if (url.pathname === '/api/git/commit' && req.method === 'GET') return await gitReader.run(res, () => apiGitCommit(res, url.searchParams));
    if (url.pathname === '/api/git/compare' && req.method === 'GET') return await gitReader.run(res, () => apiGitCompare(res, url.searchParams));
    if (url.pathname === '/api/git/mainline' && req.method === 'GET') return await gitReader.run(res, () => apiGitMainline(res, url.searchParams));
    if (url.pathname === '/api/git/merged' && req.method === 'GET') return await gitReader.run(res, () => apiGitMerged(res, url.searchParams));
    if (url.pathname === '/api/git/contains' && req.method === 'GET') return await gitReader.run(res, () => apiGitContains(res, url.searchParams));
    if (url.pathname === '/api/git/show' && req.method === 'GET') return await gitReader.run(res, () => apiGitShow(res, url.searchParams));
    if (url.pathname === '/api/git/blame' && req.method === 'GET') return await gitReader.run(res, () => apiGitBlame(res, url.searchParams));
    if (url.pathname === '/api/git/action' && req.method === 'POST') return await apiGitAction(req, res);
    if (url.pathname === '/api/terminals' && req.method === 'GET') {
      // Chat terminals live in their own namespace so the Terminal tab never lists them.
      const ns = url.searchParams.get('ns') ?? '';
      if (ns === 'chat') return await apiChatList(res);
      return sendJson(res, 200, { terminals: [...sessions.values()].filter((s) => s.ns === ns).map(sessionInfo) });
    }
    if (url.pathname === '/api/terminals' && req.method === 'POST') {
      if (url.searchParams.get('ns') === 'chat') {
        await apiChatCreate(res, url.searchParams);
        return live.poke('chats');
      }
      // "Open new terminal here": optional workspace-relative cwd.
      const cwdRel = url.searchParams.get('cwd');
      const cwdAbs = cwdRel ? resolveSafe(cwdRel) : null;
      if (cwdRel && !cwdAbs) return sendJson(res, 400, { error: 'cwd escapes root' });
      // The exercise being read, when there is one: the shell starts there if the
      // folder still exists, else in cwd. The session keeps the workspace that
      // asked, because an exercise can live outside it.
      const exerciseRel = url.searchParams.get('exercise');
      const exerciseAbs = exerciseRel ? resolveSafe(exerciseRel) : null;
      const inExercise = !!exerciseAbs && await fs.stat(exerciseAbs).then((st) => st.isDirectory(), () => false);
      try {
        const session = inExercise ? createSession(exerciseAbs, { workspace: cwdRel ?? '' }) : createSession(cwdAbs ?? undefined);
        return sendJson(res, 200, sessionInfo(session));
      } catch (e) {
        return sendJson(res, 500, { error: `failed to spawn shell: ${String(e?.message ?? e)}` });
      }
    }
    if (url.pathname === '/api/terminals/prompt' && req.method === 'POST') return await apiPromptCopy(res, url.searchParams);
    if (url.pathname === '/api/terminals' && req.method === 'DELETE') {
      const id = url.searchParams.get('id') ?? '';
      if (isTmuxId(id) || url.searchParams.get('conversation') === 'delete') {
        await apiChatStop(res, url.searchParams);
        return live.poke('chats');
      }
      const ok = killSession(id);
      live.poke('chats');
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such terminal' });
    }
    if (url.pathname === '/api/quickopen' && req.method === 'GET') return await apiQuickOpen(res, url.searchParams);
    if (url.pathname === '/api/open' && req.method === 'POST') return await apiOpen(req, res);
    if (url.pathname === '/api/term-paths' && req.method === 'GET') return await apiTermPaths(res, url.searchParams);
    if (url.pathname === '/api/resolve-paths' && req.method === 'POST') {
      const body = await readBody(req).then((b) => JSON.parse(b.toString('utf8'))).catch(() => null);
      return sendJson(res, 200, await resolveWrittenPaths(body, { root: ROOT, resolveSafe, toClientPath }));
    }
    if (url.pathname === '/api/teach/settings' && req.method === 'GET') return sendJson(res, 200, redactSettings(await effectiveSettings()));
    if (url.pathname === '/api/teach/settings' && req.method === 'PATCH') return await apiSettingsPatch(req, res);
    if (url.pathname === '/api/effect' && req.method === 'POST') return await apiEffect(req, res);
    // A change to an exercise reaches the cloud once the answer is sent, so a grading counts.
    if (req.method === 'POST' && url.pathname.startsWith('/api/exercises/')) res.once('finish', () => progressSync.changed());
    if (url.pathname === '/api/sync/settings' && req.method === 'POST') res.once('finish', () => pomodoro.changed());
    if (url.pathname.startsWith('/api/pomodoro') && (await pomodoro.route(req, res, url))) return;
    if ((url.pathname.startsWith('/api/sync/') || url.pathname.startsWith('/api/host-data')) && (await progressSync.route(req, res, url))) return;
    if (/^\/api\/(roadmaps|nodes|links|checkins|today|learner)(\/|$)/.test(url.pathname) && (await roadmaps.route(req, res, url))) return;
    if (url.pathname.startsWith('/api/learner-search') && (await learnerSearch.route(req, res, url))) return;
    if (url.pathname === '/api/map/state' && req.method === 'PATCH') res.once('finish', () => learnerSync.changed());
    if (url.pathname === '/api/map' && req.method === 'GET') res.once('finish', () => learnerSync.refresh());
    if (url.pathname.startsWith('/api/map') && (await mapData.route(req, res, url))) return;
    if (url.pathname === '/api/focus' && (await learnerSync.route(req, res, url))) return;
    if (url.pathname === '/api/activity' && (await activity.route(req, res, url))) return;
    if (/^\/api\/(exercises|chats)(\/|$)/.test(url.pathname) && (await exercises.route(req, res, url))) return;
    if (url.pathname === '/api/exercises/complete' && req.method === 'POST') return await apiExerciseComplete(req, res);
    if (url.pathname === '/api/exercises/reopen' && req.method === 'POST') return await apiExerciseReopen(req, res);
    if (url.pathname === '/api/exercises/verdict' && req.method === 'POST') return await apiExerciseVerdict(req, res);
    if (url.pathname === '/api/exercises/grade' && req.method === 'POST') return await apiExerciseGrade(req, res);
    if (url.pathname === '/api/entry' && req.method === 'DELETE') return await apiDeleteEntry(res, url.searchParams);
    if (url.pathname === '/api/entry' && req.method === 'POST') return await apiCreateEntry(req, res);
    if (url.pathname === '/api/entry' && req.method === 'PATCH') return await apiMoveEntry(req, res);
    if (url.pathname === '/api/entry/copy' && req.method === 'POST') return await apiCopyEntry(req, res);
    if (url.pathname === '/api/ports' && req.method === 'GET') return await apiPorts(res);
    if (url.pathname === '/api/lsp' && req.method === 'GET') return await apiLspList(res, url.searchParams);
    if (url.pathname === '/api/lsp' && req.method === 'POST') return await apiLspStart(req, res);
    if (url.pathname === '/api/lsp' && req.method === 'DELETE') return await apiLspStop(res, url.searchParams);
    if (url.pathname === '/api/lsp/caches' && req.method === 'GET') return await apiLspCaches(res);
    if (url.pathname === '/api/lsp/caches' && req.method === 'DELETE') return await apiLspCachesDelete(res, url.searchParams);
    if (url.pathname === '/api/lsp/stop-all' && req.method === 'POST') return await apiLspStopAll(res);
    if (url.pathname === '/api/lsp/restart' && req.method === 'POST') return await apiLspRestart(req, res);
    if (url.pathname === '/api/lsp/autostart' && req.method === 'POST') return await apiLspAutostart(req, res);
    if (url.pathname === '/api/lsp/offer' && req.method === 'GET') return await apiLspOffer(res, url.searchParams.get('path'), url.searchParams.get('workspace'));
    if (url.pathname === '/api/lsp/log' && req.method === 'GET') return await apiLspLog(res, url.searchParams.get('server') ?? url.searchParams.get('id'));
    if (url.pathname === '/api/lang-associations' && req.method === 'GET') return await apiLangAssociations(res, url.searchParams);
    if (url.pathname === '/api/settings' && req.method === 'GET') return await apiSettingsGet(res, url.searchParams);
    if (url.pathname === '/api/settings' && req.method === 'PUT') return await apiSettingsPut(req, res);
    if (url.pathname === '/api/settings/file' && req.method === 'POST') return await apiSettingsFile(req, res);
    if (url.pathname.startsWith('/api/dbt/')) return await dbtRoute(req, res, url);
    if (url.pathname === '/api/lsp/settings' && req.method === 'GET') return await apiLspSettingsGet(res, url.searchParams);
    if (url.pathname === '/api/lsp/settings' && req.method === 'PATCH') return await apiLspSettingsPatch(req, res);
    if (url.pathname === '/api/lsp/schema-catalog' && req.method === 'GET') return await apiSchemaCatalog(res);
    if (url.pathname === '/api/lsp/schema-resolve' && req.method === 'GET') return await apiSchemaResolve(res, url.searchParams);
    if (url.pathname === '/api/python/interpreters' && req.method === 'GET') return await apiPyInterpreters(res, url.searchParams);
    if (url.pathname === '/api/python/interpreter' && req.method === 'POST') return await apiPySelect(req, res);
    if (url.pathname === '/api/go/toolchains' && req.method === 'GET') return await apiGoToolchains(res, url.searchParams);
    if (url.pathname === '/api/go/toolchain' && req.method === 'POST') return await apiGoSelect(req, res);
    if (url.pathname === '/api/version' && req.method === 'GET') return await apiVersion(res);
    if (url.pathname === '/api/upgrade' && req.method === 'POST') return apiUpgrade(res);
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });
    const px = parseProxyPath(url.pathname);
    if (px) {
      if (px.rest === null) {
        // Redirect /proxy/3000 → /proxy/3000/ so the app's relative URLs resolve.
        res.writeHead(302, { location: `/proxy/${px.port}/${url.search}` });
        return res.end();
      }
      return proxyHttp(req, res, px, url);
    }
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    sendJson(res, 500, { error: String(e?.message ?? e) });
  }
});

// --- search (ripgrep, streamed) --------------------------------------------
// One rg process per request, its --json output translated into a compact
// NDJSON stream and flushed as it arrives. Streaming is the whole point: on a
// large tree the client paints its first hits in tens of milliseconds instead
// of waiting for the last file to be scanned.
//
//   GET /api/search?q=&path=&regex=1&word=1&case=1&glob=a&glob=b&ignored=1&ctx=N&limit=N
//   → {t:'f',path}                      a file with hits begins
//     {t:'m',line,text,cols:[[s,e]],off?,len?,more?}
//                                       one matching line (char offsets into
//                                       the FULL line; see the cut note below)
//     {t:'c',line,text,len?}            a context line (only with ctx=N)
//     {t:'cut',path,max}                that file hit the per-file cap
//     {t:'err',error}                   ripgrep failed (bad regex, bad glob)
//     {t:'done',matches,files,truncated,timedOut,preempted,limit}
//
// Long lines are cut to a window around the first match: text is the window,
// off is where it starts in the line, len the full line length. cols stay in
// whole-line coordinates, so replace can address the file on disk; a client
// subtracts off to draw them. more counts matches on that line not sent.
// All three are absent on an uncut line.
const SEARCH_CAP = 2000;
const SEARCH_CAP_MAX = 20_000;
const PER_FILE_CAP = 200;
const PREVIEW_CHARS = 400;
const PREVIEW_LEAD = 80;
const MAX_COLS_PER_LINE = 100;
const SEARCH_TIMEOUT_MS = 20_000;
// Several tabs or windows typing at once must not stack scans without bound:
// past this many, the oldest is stopped (it ends with preempted: true).
const MAX_ACTIVE_SEARCHES = 4;
const activeSearches = new Set();
// Never every core: terminals and language servers share the machine.
const SEARCH_THREADS = String(Math.max(2, Math.min(8, (os.availableParallelism?.() ?? os.cpus().length) - 1)));
// ignored=1 lifts .gitignore everywhere, nested repos included, which opens up
// trees like node_modules and build output. These bound what that can cost.
const IGNORED_THREADS = '4';
const IGNORED_TIMEOUT_MS = 30_000;
// Still skipped with ignored=1 unless the include box names the folder.
const IGNORED_HEAVY_DIRS = ['node_modules', '.venv', 'venv', '__pycache__', 'target', '.next', '.svelte-kit', '.cache', '.turbo'];

// rg reports paths and lines as {text}, or {bytes: base64} for anything that
// is not valid UTF-8.
function rgText(o) {
  if (!o) return '';
  if (typeof o.text === 'string') return o.text;
  if (typeof o.bytes === 'string') return Buffer.from(o.bytes, 'base64').toString('utf8');
  return '';
}

// rg submatch offsets are BYTE offsets into the line; the client indexes a JS
// string. Convert, or every highlight after a non-ASCII character is skewed.
// One forward walk (submatches arrive sorted): re-decoding the line prefix per
// submatch was quadratic and froze the server on minified files.
function charCols(text, subs) {
  const out = [];
  let b = 0, c = 0;
  const adv = (target) => {
    while (b < target && c < text.length) {
      const cp = text.codePointAt(c);
      b += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      c += cp > 0xffff ? 2 : 1;
    }
    return c;
  };
  for (const s of subs ?? []) { const a = adv(s.start); out.push([a, adv(s.end)]); }
  return out;
}

// --max-columns has no effect under --json, so a minified file would ship
// whole megabyte lines; the cut happens here instead.
function matchRecord(line, text, subs) {
  const all = subs ?? [];
  let cols = charCols(text, all.length > MAX_COLS_PER_LINE ? all.slice(0, MAX_COLS_PER_LINE) : all);
  let more = all.length - cols.length;
  const rec = { t: 'm', line, text, cols };
  if (text.length > PREVIEW_CHARS) {
    const off = Math.max(0, (cols[0]?.[0] ?? 0) - PREVIEW_LEAD);
    const end = off + PREVIEW_CHARS;
    const kept = cols.filter(([s]) => s < end);
    more += cols.length - kept.length;
    cols = kept;
    Object.assign(rec, { text: text.slice(off, end), cols, off, len: text.length });
  }
  if (more > 0) rec.more = more;
  return rec;
}

// A comma splits globs only outside braces, so *.{ts,svelte} stays one glob.
// New clients send one glob per param; this keeps a comma-joined one working.
function splitGlobList(s) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of s) {
    if (ch === '{') depth++;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((g) => g.trim()).filter(Boolean);
}

// Go-to-definition without a language server. Ask ripgrep for the lines that
// look like a declaration of one identifier: keyword-led (`function foo`,
// `class Foo`, `def foo`), a Go method with a receiver, an assigned function
// expression, or a method signature opening a block. Call sites are
// deliberately excluded — "every mention of this word" is what the search panel
// already answers, and mixing the two makes the jump land somewhere useless.
const DEFS_CAP = 50;

function definitionPattern(name) {
  const id = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    `(?:^|[^\\w$.])(?:function|class|interface|type|enum|struct|impl|trait|module|namespace|def|fn|func|const|let|var|sub|proc)\\s+${id}\\b`,
    `^\\s*func\\s+\\([^)]*\\)\\s*${id}\\b`,
    `(?:^|[^\\w$.])${id}\\s*[:=]\\s*(?:async\\s+)?(?:function\\b|\\()`,
    `^\\s*(?:(?:public|private|protected|static|async|export|readonly)\\s+)*${id}\\s*\\([^)]*\\)\\s*(?::[^{;]*)?\\{\\s*$`,
    // Jinja (dbt): {% macro name(...) %}, {% test name(...) %}, {% materialization name, ... %}.
    `\\{%-?\\s*(?:macro|test|materialization)\\s+${id}\\b`,
  ].join('|');
}
const JINJA_DEF = /\{%-?\s*(?:macro|test|materialization)\s/;

// Buffered rather than streamed like /api/search: the cap is 50 lines, and the
// caller is a click that has to decide between jumping and showing a list.
async function apiDefs(req, res, params) {
  const name = params.get('name') ?? '';
  // Anything that is not a bare identifier came from a mis-click, and would be
  // spliced straight into a regex below.
  if (!/^[A-Za-z_$][\w$]{0,127}$/.test(name)) return sendJson(res, 400, { error: 'not an identifier' });
  const dir = resolveSafe(params.get('path') ?? '.');
  if (dir === null) return sendJson(res, 400, { error: 'path escapes root' });

  const ownRules = await wsIgnoredByParent(dir);
  if (res.destroyed) return; // the 'close' handler below would come too late
  const rg = spawn(rgBin || 'rg', [
    '--json',
    '--no-messages',
    '--case-sensitive',
    '--follow',
    '--max-filesize', '2M',
    // A declaration repeated four times in one file is a re-export or an
    // overload set; more of the same file crowds out other candidates.
    '--max-count', '4',
    '--max-columns', '400',
    // The workspace root is the ignore boundary (wsIgnoredByParent).
    ...(ownRules ? ['--no-ignore-parent'] : []),
    '-e', definitionPattern(name),
    '--', dir || '.',
  ], { cwd: ROOT });

  const hits = [];
  let truncated = false;
  let tail = '';
  let sent = false;
  const finish = (payload) => {
    if (sent) return;
    sent = true;
    sendJson(res, 200, payload);
  };

  rg.on('error', (e) => finish({
    hits: [],
    error: e.code === 'ENOENT' ? 'ripgrep (rg) not found on PATH' : String(e.message ?? e),
  }));

  rg.stdout.on('data', (chunk) => {
    tail += chunk;
    const lines = tail.split('\n');
    tail = lines.pop() ?? '';
    for (const l of lines) {
      if (!l) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o.type !== 'match') continue;
      hits.push({
        path: toClientPath(rgText(o.data.path)),
        line: o.data.line_number ?? 1,
        text: rgText(o.data.lines).replace(/\r?\n$/, '').slice(0, 400),
      });
      if (hits.length >= DEFS_CAP) {
        truncated = true;
        rg.kill('SIGKILL');
        return;
      }
    }
  });

  // From a dbt file a call can only mean a Jinja macro, so a `{% macro %}` hit
  // outranks a `def name(` that sits in a comment or a doc page.
  const jinja = params.get('prefer') === 'jinja';
  rg.on('close', () => finish({ hits: jinja ? [...hits.filter((h) => JINJA_DEF.test(h.text)), ...hits.filter((h) => !JINJA_DEF.test(h.text))] : hits, truncated }));
  // A click can be abandoned by closing the tab mid-scan.
  req.on('close', () => { if (!sent) rg.kill('SIGKILL'); });
}

// --- import resolution -----------------------------------------------------
// Go-to-definition guesses; an import statement knows. Given the specifier a
// file imports a name from, this walks it to a real file so the jump lands in
// the right module instead of the first workspace-wide regex hit — which in a
// tree carrying worktrees or vendored copies is routinely the wrong one.
const MODULE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.svelte', '.vue', '.json', '.py', '.go', '.rs'];
const PROJECT_MARKERS = ['package.json', '.git', 'go.mod', 'pyproject.toml', 'Cargo.toml'];
const ALIAS_ROOTS = ['src', '.', 'app', 'lib'];

async function isFile(p) {
  try { return (await fs.stat(p)).isFile() ? p : null; } catch { return null; }
}

// Extensionless specifiers are the norm everywhere but Deno, so the extension
// has to be guessed back on — then the directory form, which is the other half
// of the same convention.
async function probeModule(base) {
  const direct = await isFile(base);
  if (direct) return direct;
  for (const e of MODULE_EXTS) {
    const hit = await isFile(base + e);
    if (hit) return hit;
  }
  for (const e of MODULE_EXTS) {
    const hit = await isFile(path.join(base, 'index' + e));
    if (hit) return hit;
  }
  return null;
}

async function nearestAncestor(fileAbs, markers) {
  let dir = path.dirname(fileAbs);
  for (let i = 0; i < 24; i++) {
    for (const m of markers) {
      // stat, not isFile: `.git` is a directory in a normal clone and a file
      // in a worktree, and either one marks the root just as well.
      try { await fs.stat(path.join(dir, m)); return dir; } catch { /* keep climbing */ }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

// tsconfig/jsconfig are JSON with comments and trailing commas in practice.
// Stripping both is cheaper and far more forgiving than pulling in a parser
// for a file that is only ever read to answer "what does @/ mean here".
function looseJson(txt) {
  const stripped = txt.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''));
  return JSON.parse(stripped.replace(/,(\s*[}\]])/g, '$1'));
}

async function pathsConfigFor(fileAbs) {
  let dir = path.dirname(fileAbs);
  for (let i = 0; i < 24; i++) {
    for (const nm of ['tsconfig.json', 'jsconfig.json']) {
      try {
        const cfg = looseJson(await fs.readFile(path.join(dir, nm), 'utf8'));
        const co = cfg.compilerOptions ?? {};
        if (co.paths || co.baseUrl) return { dir, baseUrl: co.baseUrl ?? '.', paths: co.paths ?? {} };
      } catch { /* absent or unparseable — keep climbing */ }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

function applyPathsMap(spec, cfg) {
  const base = path.resolve(cfg.dir, cfg.baseUrl || '.');
  const out = [];
  for (const [pat, targets] of Object.entries(cfg.paths)) {
    const list = Array.isArray(targets) ? targets : [];
    const star = pat.indexOf('*');
    if (star < 0) {
      if (pat === spec) for (const t of list) out.push(path.resolve(base, t));
      continue;
    }
    const head = pat.slice(0, star);
    const tail = pat.slice(star + 1);
    if (spec.length < head.length + tail.length) continue;
    if (!spec.startsWith(head) || !spec.endsWith(tail)) continue;
    const mid = spec.slice(head.length, spec.length - tail.length);
    for (const t of list) out.push(path.resolve(base, t.replace('*', mid)));
  }
  return out;
}

async function apiResolveImport(res, params) {
  const spec = params.get('spec') ?? '';
  if (!spec || spec.length > 512) return sendJson(res, 400, { error: 'bad specifier' });
  const fromAbs = resolveSafe(params.get('from') ?? '');
  if (fromAbs === null) return sendJson(res, 400, { error: 'path escapes root' });

  const cands = [];
  if (/^\.\.?\//.test(spec)) {
    cands.push(path.resolve(path.dirname(fromAbs), spec));
  } else {
    const cfg = await pathsConfigFor(fromAbs);
    if (cfg) cands.push(...applyPathsMap(spec, cfg));
    // An alias is as often a bundler convention as a tsconfig entry. `@/x`
    // means the project's source root nine times out of ten, so try that
    // rather than falling straight through to the workspace-wide scan.
    const m = /^[@~#]\/(.+)$/.exec(spec);
    if (m) {
      const root = await nearestAncestor(fromAbs, PROJECT_MARKERS);
      if (root) for (const sub of ALIAS_ROOTS) cands.push(path.resolve(root, sub, m[1]));
    }
  }

  for (const c of cands) {
    const hit = await probeModule(c);
    if (hit) return sendJson(res, 200, { path: toClientPath(hit) });
  }
  // A bare package name, or an alias nothing on disk backs. The caller falls
  // back to the declaration scan.
  return sendJson(res, 200, { path: null });
}

async function apiSearch(req, res, params) {
  const query = params.get('q') ?? '';
  if (!query) return sendJson(res, 400, { error: 'empty query' });
  const dir = resolveSafe(params.get('path') ?? '.');
  if (!dir) return sendJson(res, 400, { error: 'path escapes root' });
  // Absolute paths stay allowed (windows anchor outside the root), but a scan
  // of the whole disk is never what a search box means.
  if (dir === path.parse(dir).root) return sendJson(res, 400, { error: 'refusing to search the filesystem root' });
  const cap = Math.min(SEARCH_CAP_MAX, Math.max(1, parseInt(params.get('limit') ?? '', 10) || SEARCH_CAP));
  // Context lines count too, or ctx=10 could add ten lines per match unbounded.
  const lineCap = cap * 6;

  const ignored = params.get('ignored') === '1';
  const args = [
    '--json',
    '--no-messages',
    '--follow',
    // Dotfiles (.github/, .env.example) are searched like VS Code does; .git
    // itself is excluded by the globs pushed last below.
    '--hidden',
    '--max-filesize', '2M',
    '--max-count', String(PER_FILE_CAP),
    '--threads', ignored ? IGNORED_THREADS : SEARCH_THREADS,
    params.get('case') === '1' ? '--case-sensitive' : '--ignore-case',
  ];
  // Literal by default, like the VS Code search box: the .* toggle opts into
  // regex rather than making every stray ( or ? a syntax error.
  if (params.get('regex') !== '1') args.push('--fixed-strings');
  if (params.get('word') === '1') args.push('--word-regexp');
  // ctx=N asks for N lines around each match (the search editor tab); the
  // sidebar never sends it, so its stream is unchanged.
  const ctx = Math.min(10, Math.max(0, parseInt(params.get('ctx') ?? '0', 10) || 0));
  if (ctx > 0) args.push('--context', String(ctx));
  const globs = params.getAll('glob').flatMap(splitGlobList);
  for (const g of globs) args.push('--glob', g);
  const includes = globs.filter((g) => !g.startsWith('!'));
  const named = (s) => includes.some((g) => g.includes(s));
  if (ignored) {
    // --no-ignore-vcs, not --no-ignore: git rules are lifted (the root's and
    // every nested repo's), but .ignore / .rgignore still apply, so a folder
    // can be kept out of search for good. Heavy dirs and .env files stay out
    // unless the include box names them; the excludes go last because rg lets
    // the last matching glob win, so an include like *.js cannot pull them in.
    args.push('--no-ignore-vcs');
    for (const d of IGNORED_HEAVY_DIRS) if (!named(d)) args.push('--glob', `!**/${d}/**`);
    if (!named('.env')) args.push('--glob', '!**/.env', '--glob', '!**/.env.*');
  }
  args.push('--glob', '!**/.git/**', '--glob', '!.git');
  // The workspace root is the ignore boundary (wsIgnoredByParent): a folder the
  // enclosing repo ignores is searched by its own rules only.
  if (await wsIgnoredByParent(dir)) args.push('--no-ignore-parent');
  // rg anchors a glob with a slash at its working directory, so it runs inside
  // the searched folder: Airflow/dags then means that folder of the workspace,
  // as in VS Code, rather than a path from the server root that never matches.
  args.push('--', query, '.');

  if (res.destroyed) return; // left during the await: 'close' has already fired
  const rg = spawn(rgBin || 'rg', args, { cwd: dir });

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    // Reverse proxies buffer by default and silently collapse a stream into
    // one response at the end.
    'x-accel-buffering': 'no',
  });

  let ended = false;
  let paused = false;
  // A slow connection must not make the server buffer the whole result: stop
  // reading rg until the socket drains.
  const send = (o) => {
    if (ended) return;
    if (!res.write(JSON.stringify(o) + '\n') && !paused) {
      paused = true;
      rg.stdout.pause();
      res.once('drain', () => { paused = false; rg.stdout.resume(); });
    }
  };
  let pendingFile = null;
  // Context lines before a file's first match arrive while its header is still
  // held back; they wait here and go out right after it.
  let pendingCtx = [];
  let curFile = null;
  let fileMatches = 0;
  let matches = 0;
  let lines = 0;
  let fileCount = 0;
  let truncated = false;
  let timedOut = false;
  let preempted = false;
  let stderr = '';
  let tail = '';
  const stop = () => { try { rg.kill('SIGKILL'); } catch {} };

  const entry = { preempt: () => { preempted = true; truncated = true; stop(); } };
  while (activeSearches.size >= MAX_ACTIVE_SEARCHES) {
    const oldest = activeSearches.values().next().value;
    activeSearches.delete(oldest);
    oldest.preempt();
  }
  activeSearches.add(entry);

  rg.on('error', (e) => {
    send({ t: 'err', error: e.code === 'ENOENT' ? 'ripgrep (rg) not found on PATH' : String(e.message ?? e) });
    ended = true;
    res.end();
  });

  rg.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr = (stderr + chunk).slice(0, 4096); });

  rg.stdout.on('data', (chunk) => {
    if (truncated) return;
    tail += chunk;
    const rows = tail.split('\n');
    tail = rows.pop() ?? '';
    for (const raw of rows) {
      if (!raw) continue;
      let ev;
      try { ev = JSON.parse(raw); } catch { continue; }
      if (ev.type === 'begin') {
        // Held back until the first match actually lands, so the client never
        // renders an empty file header.
        pendingFile = toClientPath(path.resolve(dir, rgText(ev.data.path)));
        curFile = pendingFile;
        fileMatches = 0;
        pendingCtx = [];
      } else if (ev.type === 'context') {
        const text = rgText(ev.data.lines).replace(/\r?\n$/, '');
        const c = { t: 'c', line: ev.data.line_number ?? 0, text };
        if (text.length > PREVIEW_CHARS) Object.assign(c, { text: text.slice(0, PREVIEW_CHARS), len: text.length });
        if (pendingFile !== null) pendingCtx.push(c);
        else { send(c); lines++; }
      } else if (ev.type === 'match') {
        if (pendingFile !== null) {
          send({ t: 'f', path: pendingFile });
          pendingFile = null;
          fileCount++;
          for (const c of pendingCtx) send(c);
          lines += pendingCtx.length;
          pendingCtx = [];
        }
        send(matchRecord(ev.data.line_number ?? 0, rgText(ev.data.lines).replace(/\r?\n$/, ''), ev.data.submatches));
        lines++;
        // rg stops a file silently at --max-count; say so, or the file looks complete.
        if (++fileMatches === PER_FILE_CAP) send({ t: 'cut', path: curFile, max: PER_FILE_CAP });
        if (++matches >= cap || lines >= lineCap) {
          truncated = true;
          stop();
          break;
        }
      }
    }
  });

  // Every scan has a deadline: a slow mount or a huge absolute path is stopped
  // and reported, rather than holding disk and CPU indefinitely.
  const timeout = setTimeout(() => {
    timedOut = true;
    truncated = true;
    stop();
  }, ignored ? IGNORED_TIMEOUT_MS : SEARCH_TIMEOUT_MS);

  rg.on('close', (code) => {
    clearTimeout(timeout);
    activeSearches.delete(entry);
    // Exit 2 with no hits is a real failure (bad regex, bad glob); with hits
    // it is only an unreadable file somewhere, which --no-messages hides.
    if (code === 2 && matches === 0 && !truncated) send({ t: 'err', error: stderr.trim() || 'search failed' });
    send({ t: 'done', matches, files: fileCount, truncated, timedOut, preempted, limit: cap });
    ended = true;
    res.end();
  });

  // Retyping in the search box aborts the previous fetch. Without this the
  // orphaned rg keeps scanning the disk for a result nobody will read — the
  // same stray-process failure mode the terminal sessions had.
  req.on('close', stop);
}

// --- search: replace -------------------------------------------------------
//
//   POST /api/replace  {q, case, word, regex, replace, preserveCase,
//                       files: [{path, hits: [{line, cols: [[s,e],...]}]}]}
//   → {replaced, files: [{path, replaced, skipped, error?}]}
//
// Only the matches the client is showing are replaced, addressed by line and
// UTF-16 column, never by re-running the search: the result list is what the
// user reviewed. Each target is re-checked against the file as it is now, so
// a line edited since the search ran is skipped rather than rewritten blind.
// ripgrep speaks Rust regex and this re-check speaks JS regex; the two agree
// on everyday patterns, and where they part the column check fails and the
// match is skipped, never misplaced.

function replaceRegex(q, { matchCase, word, regex }) {
  let src = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (word) src = `\\b(?:${src})\\b`;
  return new RegExp(src, matchCase ? 'g' : 'gi');
}

// $& $1 $<name> $$ as in JS, plus \n \t \\ in regex mode, the way VS Code
// reads its replace box. Literal mode inserts the text exactly as typed.
function expandReplacement(repl, m, regex) {
  if (!regex) return repl;
  let out = '';
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i];
    const n = repl[i + 1];
    if (c === '\\' && n !== undefined) {
      out += n === 'n' ? '\n' : n === 't' ? '\t' : n === '\\' ? '\\' : c + n;
      i++;
    } else if (c === '$' && n === '$') { out += '$'; i++; }
    else if (c === '$' && n === '&') { out += m[0]; i++; }
    else if (c === '$' && n === '<') {
      const close = repl.indexOf('>', i);
      const name = close === -1 ? null : repl.slice(i + 2, close);
      if (name && m.groups && name in m.groups) { out += m.groups[name] ?? ''; i = close; }
      else out += c;
    } else if (c === '$' && /[0-9]/.test(n ?? '')) {
      let k = n;
      if (/[0-9]/.test(repl[i + 2] ?? '') && Number(n + repl[i + 2]) < m.length) k = n + repl[i + 2];
      if (Number(k) > 0 && Number(k) < m.length) { out += m[Number(k)] ?? ''; i += k.length; }
      else out += c;
    } else out += c;
  }
  return out;
}

// AB in VS Code: FOO → BAR, foo → bar, Foo → Bar.
function preserveCase(matched, repl) {
  if (!/[a-z]/i.test(matched)) return repl;
  if (matched === matched.toUpperCase()) return repl.toUpperCase();
  if (matched === matched.toLowerCase()) return repl.toLowerCase();
  if (matched[0] === matched[0].toUpperCase() && matched.slice(1) === matched.slice(1).toLowerCase()) {
    return repl.charAt(0).toUpperCase() + repl.slice(1).toLowerCase();
  }
  return repl;
}

async function replaceInFile(rel, hits, re, opts) {
  const abs = resolveSafe(rel);
  if (!abs) return { path: rel, replaced: 0, skipped: 0, error: 'path escapes root' };
  const buf = await fs.readFile(abs);
  const text = buf.toString('utf8');
  const want = hits.reduce((n, h) => n + (h.cols?.length ?? 0), 0);
  // A lossy decode would be written back as replacement characters.
  if (looksBinary(buf) || !Buffer.from(text, 'utf8').equals(buf)) {
    return { path: rel, replaced: 0, skipped: want, error: 'not a UTF-8 text file' };
  }
  // Split keeping each line's own ending, so CRLF and a missing final newline
  // survive untouched.
  const parts = text.split(/(\r\n|\n|\r)/);
  let replaced = 0;
  let skipped = 0;
  for (const h of hits) {
    const idx = (h.line - 1) * 2;
    const line = parts[idx];
    if (typeof line !== 'string') { skipped += h.cols.length; continue; }
    const targets = new Set(h.cols.map(([a, b]) => `${a}:${b}`));
    let hit = 0;
    re.lastIndex = 0;
    const next = line.replace(re, (...args) => {
      const groups = typeof args[args.length - 1] === 'object' ? args[args.length - 1] : undefined;
      const off = args[args.length - (groups ? 3 : 2)];
      const m = args.slice(0, args.length - (groups ? 3 : 2));
      m.groups = groups;
      if (!targets.has(`${off}:${off + m[0].length}`)) return m[0];
      hit++;
      const r = expandReplacement(opts.replace, m, opts.regex);
      return opts.preserveCase ? preserveCase(m[0], r) : r;
    });
    replaced += hit;
    skipped += h.cols.length - hit;
    parts[idx] = next;
  }
  if (replaced) {
    const refused = await moveRefusal(abs);
    if (refused) return { path: rel, replaced: 0, skipped: want, error: refused.error };
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-tmp-${process.pid}`);
    try {
      await fs.writeFile(tmp, parts.join(''), 'utf8');
      await commitTemp(tmp, abs);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
  return { path: rel, replaced, skipped };
}

async function apiReplace(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const { q, replace, files } = body ?? {};
  if (typeof q !== 'string' || !q || typeof replace !== 'string' || !Array.isArray(files)) {
    return sendJson(res, 400, { error: 'q, replace and files required' });
  }
  const opts = { matchCase: !!body.case, word: !!body.word, regex: !!body.regex, replace, preserveCase: !!body.preserveCase };
  let re;
  try {
    re = replaceRegex(q, opts);
  } catch (e) {
    return sendJson(res, 400, { error: `pattern: ${e.message}` });
  }
  const out = [];
  let total = 0;
  // One file at a time: a replace-all over hundreds of files should not open
  // hundreds of descriptors at once on a shared host.
  for (const f of files) {
    if (typeof f?.path !== 'string' || !Array.isArray(f.hits)) continue;
    try {
      const r = await replaceInFile(f.path, f.hits, re, opts);
      total += r.replaced;
      out.push(r);
    } catch (e) {
      out.push({ path: f.path, replaced: 0, skipped: f.hits.length, error: String(e.message ?? e) });
    }
  }
  sendJson(res, 200, { replaced: total, files: out });
}

// --- search editor: write edited result lines back -------------------------
//
//   POST /api/edit-lines  {files: [{path, lines: [{line, from, to}]}], dryRun?, force?}
//   → {changed, files: [{path, changed, skipped, skippedLines, error?}]}
//   skippedLines: [{line, reason, now?}], one per line not written; `now` is
//   the line's text on disk when it no longer reads as `from`.
//   dryRun: check every line, write nothing; `changed` counts what would be
//   written. force: write a line even when its disk text is no longer `from`
//   (the user chose to overwrite); a line past the end is still skipped.
//
// Each edited line names the text the search showed (from) and the text to
// write (to). A line whose text on disk is no longer `from` is skipped, never
// overwritten: the file changed since the search ran. A `to` holding line
// breaks writes several lines in place of one. Line endings, including
// a missing final newline, are kept as they are.

async function editLinesInFile(rel, lines, { dryRun = false, force = false } = {}) {
  const abs = resolveSafe(rel);
  if (!abs) return { path: rel, changed: 0, skipped: lines.length, error: 'path escapes root' };
  const buf = await fs.readFile(abs);
  const text = buf.toString('utf8');
  if (looksBinary(buf) || !Buffer.from(text, 'utf8').equals(buf)) {
    return { path: rel, changed: 0, skipped: lines.length, error: 'not a UTF-8 text file' };
  }
  const parts = text.split(/(\r\n|\n|\r)/);
  let changed = 0;
  const skippedLines = [];
  for (const l of lines) {
    const idx = (l.line - 1) * 2;
    let reason = null;
    if (!Number.isInteger(l.line) || l.line < 1 || typeof l.from !== 'string' || typeof l.to !== 'string') reason = 'malformed edit';
    else if (idx >= parts.length) reason = 'the file is now shorter';
    else if (parts[idx] !== l.from && !force) reason = 'the line changed on disk since the search';
    if (reason) {
      skippedLines.push(idx < parts.length && reason !== 'malformed edit' ? { line: l.line, reason, now: parts[idx] } : { line: l.line, reason });
      continue;
    }
    // A line that now holds line breaks becomes several lines, each ended
    // with this file's own break; the lines after it move down.
    parts[idx] = l.to.split(/\r\n|\n|\r/).join(parts[idx + 1] || parts[idx - 1] || '\n');
    changed++;
  }
  if (changed && !dryRun) {
    const refused = await moveRefusal(abs);
    if (refused) return { path: rel, changed: 0, skipped: 0, skippedLines: [], error: refused.error };
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.gmd-tmp-${process.pid}`);
    try {
      await fs.writeFile(tmp, parts.join(''), 'utf8');
      await commitTemp(tmp, abs);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
  return { path: rel, changed, skipped: skippedLines.length, skippedLines };
}

async function apiEditLines(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const files = body?.files;
  if (!Array.isArray(files)) return sendJson(res, 400, { error: 'files required' });
  const out = [];
  let total = 0;
  for (const f of files) {
    if (typeof f?.path !== 'string' || !Array.isArray(f.lines)) continue;
    try {
      const r = await editLinesInFile(f.path, f.lines, { dryRun: body.dryRun === true, force: body.force === true });
      total += r.changed;
      out.push(r);
    } catch (e) {
      out.push({ path: f.path, changed: 0, skipped: f.lines.length, error: String(e.message ?? e) });
    }
  }
  sendJson(res, 200, { changed: total, files: out });
}

// --- git (source control) ---------------------------------------------------
// A thin, synchronous shell over the git CLI. No libgit2, no daemon: every
// call is one short-lived `git` invocation, which keeps the whole feature
// dependency-free and behaves identically to what the user would type.
//
//   GET  /api/git/repos            repos under the workspace (depth-2 scan)
//   GET  /api/git/status?repo=     branch/ahead/behind + staged & unstaged files
//   GET  /api/git/diff?repo=&path=&staged=1   parsed hunks for one file
//   POST /api/diff/compare         {leftPath, rightPath|rightText} → same hunks
//   POST /api/diff/apply           apply one compare hunk onto either side
//   GET  /api/git/refs?repo=       branch/tag names for the compare picker
//   GET  /api/git/log?repo=&limit=&skip=&grep=&author=&path=&sha=&find=
//                                  commit DAG across all refs, for the graph
//   GET  /api/git/commit?repo=&sha= one commit's metadata + changed files
//   GET  /api/git/compare?repo=&base=&mode=   changed files vs a base ref
//   GET  /api/git/show?path=&stage=|&ref=     one file's committed content
//   GET  /api/git/blame?path=                 who last touched each line
//   POST /api/git/action           {op: stage|unstage|discard|apply|commit|
//                                   continue|abort|fetch|pull|push|sync}
const GIT_MAX = 16 * 1024 * 1024;
const GIT_SKIP = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__']);

// The response a git read is being run for, so git() can stop the process when
// that client goes away. Set only for GET /api/git/*: a write always finishes.
const gitReader = new AsyncLocalStorage();

// Resolves, never rejects, for anything git or the OS says: {code, out, err}.
// Async so a slow status or log holds up nobody else. `over` marks output past
// GIT_MAX. Always await it: a forgotten one raises no error, the caller just
// sees `code` as undefined.
function git(args, cwd, input, env) {
  const res = gitReader.getStore();
  if (res?.destroyed) return Promise.resolve({ code: -1, out: '', err: 'client disconnected' });
  // status and diff take index.lock just to save refreshed file times. Running
  // beside a stage or commit, that would make the write fail. gitStatus lifts
  // this when no write is waiting.
  const noLock = args[0] === 'status' || args[0] === 'diff' ? { GIT_OPTIONAL_LOCKS: '0' } : null;
  return new Promise((resolve, reject) => {
    const failed = (e) => ({ code: -1, out: '', err: e.code === 'ENOENT' ? 'git not found on PATH' : `spawnSync git ${e.code}` });
    let p;
    try {
      // --no-pager matters even for plumbing: a configured pager would otherwise
      // swallow stdout the moment someone sets core.pager globally.
      p = spawn('git', ['--no-pager', ...args], { cwd, env: { ...process.env, ...noLock, ...env } });
    } catch (e) {
      // Some spawn errors (ENOTDIR, E2BIG) are thrown rather than emitted.
      if (e.syscall?.startsWith('spawn')) return resolve(failed(e));
      return reject(e);
    }
    // Out of file handles, node gives a child with no streams and emits the
    // error later. Unheard, that error would stop the server.
    if (!p.stdout) return p.on('error', (e) => resolve(failed(e)));
    const out = [];
    const err = [];
    let over = false;
    let exited = null; // the timer that ends the wait for a hook's leftovers
    const collect = (stream, into) => {
      let size = 0;
      stream.on('data', (d) => {
        size += d.length;
        exited?.refresh();
        if (size > GIT_MAX) { over = true; p.kill(); } else into.push(d);
      });
    };
    collect(p.stdout, out);
    collect(p.stderr, err);
    const stop = () => p.kill();
    res?.once('close', stop);
    const done = (r) => { res?.off('close', stop); resolve(r); };
    p.on('error', (e) => done(failed(e)));
    const finish = (code) => {
      clearTimeout(exited);
      if (over) return done({ ...failed({ code: 'ENOBUFS' }), over });
      done({ code: code ?? -1, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8').trim() });
    };
    p.on('close', finish);
    // A hook may start a program that keeps running and holds git's output open,
    // so 'close' would not come until that program ends. git itself is done.
    if (args[0] === 'commit' || args[0] === 'checkout') {
      p.on('exit', (code) => { exited = setTimeout(finish, 1000, code); });
    }
    // git may exit without reading its input; its exit code says why.
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}

// Writes to one repository run one at a time, in the order they arrived, since
// two at once would collide on index.lock. Reads do not queue. The key is the
// common git dir, so linked worktrees and subfolders share one queue. Fetch and
// push stay out: they never touch the index and can take minutes. With
// `ifBusy`, a call that would have to wait runs that instead, at once.
const gitQueues = new Map(); // git dir → the last write queued
let gitKeyTurn = Promise.resolve();
async function gitExclusive(abs, fn, ifBusy) {
  // Looked up in turn as well, or a slow lookup would let a later write pass.
  const lookup = gitKeyTurn.then(async () => {
    const r = await git(['rev-parse', '--git-common-dir'], abs);
    const key = r.code === 0 ? path.resolve(abs, r.out.trim()) : abs;
    return fs.realpath(key).catch(() => key);
  });
  const started = lookup.then((key) => {
    if (ifBusy && gitQueues.has(key)) return { run: ifBusy() };
    const run = (gitQueues.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.then(() => {}, () => {});
    gitQueues.set(key, settled);
    settled.then(() => { if (gitQueues.get(key) === settled) gitQueues.delete(key); });
    return { run };
  });
  gitKeyTurn = started.then(() => {}, () => {});
  return (await started).run;
}

// Status takes a turn in the queue when it is free, so git can save the file
// times it refreshed. Unsaved, every later status reads each touched file again.
// Behind a write it must not wait (a pull can hold the queue for two minutes),
// so then it runs beside it and saves nothing.
function gitStatus(abs) {
  const status = (env) => git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--branch'], abs, undefined, env);
  return gitExclusive(abs, () => status({ GIT_OPTIONAL_LOCKS: process.env.GIT_OPTIONAL_LOCKS ?? '1' }), () => status());
}

// Git commands that may wait on something other than the disk: the network
// (fetch, pull, push) or an editor (rebase --continue, cherry-pick --continue).
// Nobody can answer a prompt from here, so every way git has of asking is shut:
// GIT_TERMINAL_PROMPT=0 for https credentials, GIT_EDITOR=true so a continue
// keeps the message git prepared, a new session so ssh has no terminal to read
// a passphrase or host key answer from, and BatchMode when no ssh command is
// configured. A credential helper or ssh agent still works, since neither
// prompts. The timeout is the backstop for whatever still finds a way to wait.
// It stops the whole process group: a pull's own fetch or ssh child would hold
// the output open, so 'close' would never come and the write queue would stay
// shut. SIGTERM goes first so git removes its lock files.
async function gitRun(args, cwd, timeoutMs = 120_000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' };
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH && (await git(['config', 'core.sshCommand'], cwd)).code !== 0) {
    env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  }
  return new Promise((resolve) => {
    const p = spawn('git', ['--no-pager', ...args], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    if (!p.stdout) return p.on('error', (e) => resolve({ code: -1, out: '', err: String(e.message ?? e) })); // see git()
    let out = '';
    let err = '';
    let timedOut = false;
    const signal = (name) => {
      try { if (process.platform === 'win32') p.kill(name); else process.kill(-p.pid, name); } catch {}
    };
    const stopped = () => resolve({ code: -1, out, err: `git ${args[0]} gave no answer in ${timeoutMs / 1000} s and was stopped` });
    let timer = setTimeout(() => {
      timedOut = true;
      signal('SIGTERM');
      timer = setTimeout(() => { signal('SIGKILL'); stopped(); }, 3000);
    }, timeoutMs);
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => { if (out.length < GIT_MAX) out += d; });
    p.stderr.on('data', (d) => { if (err.length < GIT_MAX) err += d; });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: '', err: e.code === 'ENOENT' ? 'git not found on PATH' : String(e.message ?? e) });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return stopped();
      resolve({ code: code ?? -1, out, err: err.trim() });
    });
  });
}

// The part of a failed git command's output a person can act on. git wraps its
// reason in advice lines (`hint:`) and progress noise, and the panel has room
// for a few lines at most, so those are dropped and the rest is capped.
function gitError(r) {
  const lines = `${r.err}\n${r.err ? '' : r.out}`.split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l && !l.startsWith('hint:'));
  return lines.slice(0, 4).join('\n') || `git exited ${r.code}`;
}

// Which multi-step operation has stopped half way, read from the control files
// git leaves behind. Porcelain status says nothing about any of them, and each
// has its own continue and abort, so the panel needs the name, not a flag.
// A rebase is checked first: it runs on the same sequencer machinery as a
// cherry-pick, and when both could match, the rebase is what must be continued.
// --git-path is asked rather than assuming .git/, so a worktree or a submodule
// answers correctly.
async function gitOperation(abs) {
  const gitPath = async (name) => {
    const r = await git(['rev-parse', '--git-path', name], abs);
    const rel = r.code === 0 ? r.out.trim() : '';
    return rel ? path.resolve(abs, rel) : null;
  };
  const exists = async (name) => {
    const p = await gitPath(name);
    return p ? fs.stat(p).then(() => true, () => false) : false;
  };
  const read = async (name) => {
    const p = await gitPath(name);
    return p ? (await fs.readFile(p, 'utf8').catch(() => '')).trim() : '';
  };
  if (await exists('rebase-merge')) {
    const n = await read('rebase-merge/msgnum');
    const of = await read('rebase-merge/end');
    return { operation: 'rebase', step: n && of ? `${n}/${of}` : '', gitPath };
  }
  if (await exists('rebase-apply')) {
    // `git am` keeps its state in the same directory; the file `applying`
    // is how git itself tells the two apart.
    const am = await exists('rebase-apply/applying');
    const n = await read('rebase-apply/next');
    const of = await read('rebase-apply/last');
    return { operation: am ? 'am' : 'rebase', step: n && of ? `${n}/${of}` : '', gitPath };
  }
  if (await exists('MERGE_HEAD')) return { operation: 'merge', step: '', gitPath };
  if (await exists('CHERRY_PICK_HEAD')) return { operation: 'cherry-pick', step: '', gitPath };
  if (await exists('REVERT_HEAD')) return { operation: 'revert', step: '', gitPath };
  // A multi-commit cherry-pick or revert whose stopped step was committed by
  // hand: the *_HEAD file is gone but the rest of the list is still queued.
  const todo = await read('sequencer/todo');
  if (todo) {
    const verb = todo.split('\n')[0].split(' ')[0];
    if (verb === 'pick' || verb === 'p') return { operation: 'cherry-pick', step: '', gitPath };
    if (verb === 'revert') return { operation: 'revert', step: '', gitPath };
  }
  return { operation: '', step: '', gitPath };
}

// Reject anything that could climb out of the repo before it reaches the CLI.
// resolveSafe guards ROOT; this guards the repo-relative half.
function cleanRepoPath(p) {
  if (typeof p !== 'string' || !p) return null;
  if (p.startsWith('/') || p.split('/').includes('..')) return null;
  return p;
}

// Depth-2 scan rather than a single `rev-parse`: the anchor is often a
// container of sibling checkouts (~/dev), not a repo itself. A directory that
// IS a repo is not descended into — anything below it is a submodule, which
// deserves its own treatment and would otherwise pollute the list.
//
// The scan starts at the open workspace, not at the server's start directory,
// so the panel lists what the folder in view actually contains. Descending
// alone is not enough: anchoring *inside* a checkout (~/dev/repo/src) finds
// nothing below it, so the enclosing checkout is located by climbing first and
// listed ahead of the rest. For a workspace inside the start directory the
// climb stops there — repo ids are relative to it, so a repo above would be
// unaddressable. A workspace outside it addresses repos absolutely instead,
// so that one climbs all the way to the filesystem root.
// A `.git` entry alone does not make a usable checkout. A linked worktree and
// a submodule both store a pointer file where an ordinary repository keeps a
// directory, and a worktree's pointer goes stale the moment either side of the
// pair is moved — at which point git refuses the directory outright. Classify
// rather than assume, so discovery can tell "nothing here" apart from "a real
// repository whose link broke", and so only the second one gets healed.
async function inspectCheckout(abs) {
  let st;
  try {
    st = await fs.lstat(path.join(abs, '.git'));
  } catch {
    return null;
  }
  if (st.isDirectory()) return { kind: 'repo' };
  let raw = '';
  try {
    raw = await fs.readFile(path.join(abs, '.git'), 'utf8');
  } catch {
    return { kind: 'repo' };
  }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
  if (!m) return { kind: 'repo' };
  const target = path.resolve(abs, m[1]);
  const seg = target.split(path.sep);
  // `<owner>/.git/worktrees/<name>` is a linked worktree, and so is
  // `<owner>.git/worktrees/<name>` — the bare layout, where the repository
  // directory is itself the git directory with no working tree over it.
  // `<super>/.git/modules/<name>` is a submodule: the same pointer shape, an
  // entirely different repair, so it must never be handed a worktree one.
  const gitdirName = seg[seg.length - 3] ?? '';
  const isWorktree =
    seg.length >= 4 && seg[seg.length - 2] === 'worktrees' && (gitdirName === '.git' || gitdirName.endsWith('.git'));
  const isSubmodule = seg.length >= 4 && seg[seg.length - 2] === 'modules' && gitdirName === '.git';
  let alive = false;
  try {
    await fs.stat(target);
    alive = true;
  } catch {
    // the pointer names a git directory that is no longer there
  }
  if (isSubmodule) return { kind: 'submodule', gitdir: target, name: seg[seg.length - 1], alive };
  if (!isWorktree) return { kind: 'repo', gitdir: target };
  const name = seg[seg.length - 1];
  // The owner is the directory holding the git directory the pointer names —
  // except in the bare layout, where that git directory IS the repository.
  const owner = (gitdirName === '.git' ? seg.slice(0, -3) : seg.slice(0, -2)).join(path.sep) || path.sep;
  if (!alive) return { kind: 'worktree-broken', gitdir: target, name, owner };
  // A link has two halves and either can rot alone. Moving the OWNER leaves a
  // pointer at a git directory that is gone — caught above. Moving the
  // WORKTREE leaves that pointer perfectly good and puts the staleness in the
  // other half: the registry's `gitdir` back-pointer, still naming where this
  // directory used to be. Git calls such a worktree prunable and declines to
  // see it, and only reading the back-pointer tells the two cases apart. It is
  // also what makes an owner provable rather than guessed at by name.
  let back = '';
  try {
    back = (await fs.readFile(path.join(target, 'gitdir'), 'utf8')).trim();
  } catch {
    // no back-pointer to read — treat the link as intact
  }
  if (back && path.resolve(back) !== path.join(abs, '.git'))
    return { kind: 'worktree-broken', gitdir: target, name, owner, stale: 'back' };
  return { kind: 'worktree', gitdir: target, name, owner };
}

// Every repair, and every repository offered to the client as context, is
// confined to the served root. A repo id is a handle each write endpoint
// accepts, so naming one from outside would hand out a way to commit beyond
// the jail — and repairing one would rewrite a repository nobody pointed the
// server at.
const insideRoot = (p) => p === ROOT || p.startsWith(ROOT + path.sep);

// A worktree's NAME is not its identity: two unrelated repositories can each
// own one called `main`. What proves ownership is the registry entry naming
// this directory back, and that back-pointer is precisely the half that
// survives when the owner is the side that moved. Matching on the name alone
// would put a stranger's path into the command this server tells the user to
// run — a command that, run, de-registers a worktree that was working fine.
async function registersWorktree(abs, name, wtAbs, staleOwner) {
  let back = '';
  try {
    back = (await fs.readFile(path.join(abs, '.git', 'worktrees', name, 'gitdir'), 'utf8')).trim();
  } catch {
    return false;
  }
  const target = path.resolve(back);
  // The registry names this very directory: proven outright. That is the shape
  // of a healthy pair, and of one where only the owner was moved.
  if (target === path.join(wtAbs, '.git')) return true;
  // It names somewhere else, which is one of two very different things: a
  // stranger's live worktree, in which case this candidate is emphatically not
  // the owner — or the place this worktree used to stand before both halves of
  // the link were dragged apart. Only the second has a dead back-pointer.
  try {
    await fs.stat(target);
    return false;
  } catch {
    // dead — the pair may still be a pair
  }
  // Nothing on disk connects them any more, so the two dead pointers have to
  // corroborate each other: the worktree's pointer must name a repository
  // called what this candidate is called, and the candidate's registry must
  // name a directory called what this worktree is called. A stranger that
  // merely reused a worktree name fails the first half, which is the entire
  // reason for asking.
  if (!staleOwner) return false;
  if (path.basename(path.dirname(target)) !== path.basename(wtAbs)) return false;
  return path.basename(staleOwner) === path.basename(abs);
}

// The checkout that owns a broken worktree is rarely an ancestor of it: the
// common layout puts a repository and its worktrees side by side, which makes
// the owner a *cousin* — reachable neither by climbing from the worktree nor
// by descending into it. It is found by name instead. Every linked worktree
// has a directory of the same name under its owner's `.git/worktrees/`, and
// that name survives whatever move broke the pointers, so it is the one piece
// of the link still trustworthy. The search climbs from the worktree and
// glances one level sideways at each step, stopping at the served root — a
// handful of stats, and only ever run when something is already broken.
async function findWorktreeOwner(wtAbs, name, staleOwner) {
  if (!name) return null;
  // `startsWith(ROOT + sep)` alone is false when the workspace IS the served
  // root — which is the headline case here, a worktree opened directly. Without
  // the equality the climb had no stopping condition inside the jail at all,
  // and walked to the filesystem root reading and repairing repositories the
  // server was never given.
  const inside = wtAbs === ROOT || wtAbs.startsWith(ROOT + path.sep);
  const reachable = (p) => (inside ? insideRoot(p) : true);
  // Served from outside the jail there is no root to stop at, so the climb is
  // capped instead. A handful of levels covers every sibling layout, and a
  // readdir of the home directory and of `/` per broken worktree is not
  // something a panel refresh has any business doing.
  let hops = 8;
  let dir = path.dirname(wtAbs);
  for (;;) {
    if (reachable(dir) && (await registersWorktree(dir, name, wtAbs, staleOwner))) return dir;
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      // unreadable level — keep climbing rather than give up
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || GIT_SKIP.has(e.name)) continue;
      const cand = path.join(dir, e.name);
      if (cand === wtAbs || !reachable(cand)) continue;
      if (await registersWorktree(cand, name, wtAbs, staleOwner)) return cand;
    }
    if (inside && dir === ROOT) return null;
    if (--hops <= 0) return null;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// `worktree list --porcelain` from the owner: the authoritative roster of a
// repository's worktrees, including ones that live nowhere near the workspace.
async function listWorktrees(ownerAbs) {
  // `-z` because a path is bytes rather than a line: without it git cannot
  // represent a checkout whose directory name contains a newline, and says so.
  const r = await git(['worktree', 'list', '--porcelain', '-z'], ownerAbs);
  if (r.code !== 0) return [];
  const out = [];
  let cur = null;
  for (const line of r.out.split('\0')) {
    if (line.startsWith('worktree ')) {
      cur = { abs: line.slice(9), branch: '', prunable: false };
      out.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  return out;
}

async function findRepos(baseAbs = ROOT, depth = 2, climb = true) {
  const found = [];
  const seen = new Set();
  const add = (abs, info) => {
    if (seen.has(abs)) return;
    seen.add(abs);
    found.push({ abs, ...info });
  };
  for (let abs = baseAbs; ; ) {
    const info = await inspectCheckout(abs);
    if (info) {
      add(abs, info);
      // A checkout whose link is broken is a dead end, not an answer. Stopping
      // the climb on it is what used to hide a perfectly good repository one
      // directory further up behind a child that git refuses to open.
      if (info.kind !== 'worktree-broken') break;
    }
    if (abs === ROOT || !climb) break;
    const up = path.dirname(abs);
    if (up === abs) break; // filesystem root — dirname('/') is '/'
    abs = up;
  }
  async function walk(abs, d) {
    let entries;
    try {
      entries = await fs.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === '.git')) {
      add(abs, (await inspectCheckout(abs)) ?? { kind: 'repo' });
      return;
    }
    if (d <= 0) return;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || GIT_SKIP.has(e.name)) continue;
      await walk(path.join(abs, e.name), d - 1);
    }
  }
  await walk(baseAbs, depth);
  return found;
}

// `## main...origin/main [ahead 1, behind 2]`, or `## HEAD (no branch)`, or
// `## No commits yet on main`.
function parseBranchLine(rec) {
  const out = { branch: '', upstream: '', ahead: 0, behind: 0 };
  let head = rec.slice(3);
  const noCommits = /^No commits yet on (.+)$/.exec(head);
  if (noCommits) return { ...out, branch: noCommits[1], empty: true };
  const bracket = /\s\[(.+)\]$/.exec(head);
  if (bracket) {
    head = head.slice(0, bracket.index);
    const ahead = /ahead (\d+)/.exec(bracket[1]);
    const behind = /behind (\d+)/.exec(bracket[1]);
    if (ahead) out.ahead = +ahead[1];
    if (behind) out.behind = +behind[1];
  }
  const dots = head.indexOf('...');
  if (dots === -1) out.branch = head;
  else {
    out.branch = head.slice(0, dots);
    out.upstream = head.slice(dots + 3);
  }
  return out;
}

// -z output is NUL-separated with no quoting, so paths containing spaces,
// quotes or newlines survive intact — the reason not to parse plain porcelain.
function parseStatus(z) {
  const parts = z.split('\0');
  const out = { branch: '', upstream: '', ahead: 0, behind: 0, empty: false, files: [] };
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    if (rec.startsWith('## ')) {
      Object.assign(out, parseBranchLine(rec));
      continue;
    }
    const x = rec[0];
    const y = rec[1];
    const p = rec.slice(3);
    // Renames and copies emit the destination first, then the source as its
    // own record — consume it here or it reads back as a phantom file.
    const orig = x === 'R' || x === 'C' ? parts[++i] ?? null : null;
    out.files.push({ path: p, x, y, orig });
  }
  return out;
}

function parseDiff(text) {
  const hunks = [];
  let cur = null;
  let oldLn = 0;
  let newLn = 0;
  for (const raw of text.split('\n')) {
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw);
      if (!m) continue;
      oldLn = +m[1];
      newLn = +m[3];
      cur = {
        oldStart: +m[1],
        oldLines: m[2] === undefined ? 1 : +m[2],
        newStart: +m[3],
        newLines: m[4] === undefined ? 1 : +m[4],
        section: m[5].trim(),
        lines: [],
      };
      hunks.push(cur);
      continue;
    }
    if (!cur) continue;
    const t = raw[0];
    if (t === '+') cur.lines.push({ t: '+', n: newLn++, o: null, text: raw.slice(1) });
    else if (t === '-') cur.lines.push({ t: '-', n: null, o: oldLn++, text: raw.slice(1) });
    else if (t === ' ') cur.lines.push({ t: ' ', n: newLn++, o: oldLn++, text: raw.slice(1) });
    else if (t === '\\') cur.lines.push({ t: '\\', n: null, o: null, text: raw.slice(1) });
  }
  return hunks;
}

// Rebuild a hunk as a standalone patch containing only the selected lines.
// The asymmetric demotions are the whole trick behind line-level staging, and
// they MIRROR depending on which side the patch will be matched against:
//   forward apply (stage → index):   unselected '+' dropped, unselected '-'
//     demoted to context — the pre-image is the side WITHOUT the additions.
//   reverse apply (unstage/revert):  unselected '+' demoted to context — it
//     exists in the target file and must match — and unselected '-' dropped.
// Getting this backwards makes git reject the patch ("does not apply") the
// moment a hunk mixes selected and unselected changes.
function buildPatch(relPath, hunk, sel, reverse) {
  const body = [];
  let oldCount = 0;
  let newCount = 0;
  for (let i = 0; i < hunk.lines.length; i++) {
    const l = hunk.lines[i];
    if (l.t === '\\') {
      body.push('\\' + l.text);
      continue;
    }
    if (l.t === ' ') {
      body.push(' ' + l.text);
      oldCount++;
      newCount++;
      continue;
    }
    const on = sel.has(i);
    if (l.t === '+') {
      if (on) {
        body.push('+' + l.text);
        newCount++;
      } else if (reverse) {
        body.push(' ' + l.text);
        oldCount++;
        newCount++;
      }
    } else if (on) {
      body.push('-' + l.text);
      oldCount++;
    } else if (!reverse) {
      body.push(' ' + l.text);
      oldCount++;
      newCount++;
    }
  }
  const header = `@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@`;
  return `--- a/${relPath}\n+++ b/${relPath}\n${header}\n${body.join('\n')}\n`;
}

async function rawDiff(repoAbs, rel, staged, untracked, base, head, from) {
  const common = ['--no-color', '--no-ext-diff', '-U3'];
  // An untracked file has nothing to diff against, so compare it to /dev/null
  // rather than synthesising a hunk by hand — this also gets binary detection
  // and the missing-trailing-newline marker for free. It exits 1 by design.
  // This wins over `base` on purpose: a file absent from the base tree has
  // the same whole-file-add shape whichever view asked for it.
  if (untracked) return await git(['diff', '--no-index', ...common, '--', '/dev/null', rel], repoAbs);
  // Both sides pinned: the working tree is out of the picture entirely, which
  // is why every mutation refuses this shape (nothing on disk to patch).
  // `from` is the old path of a rename the compare view detected: both paths
  // go in the pathspec and -M pairs them, so the hunks are the edit made on
  // top of the move rather than a whole-file delete plus a whole-file add.
  const paths = from && from !== rel ? ['-M', '--', from, rel] : ['--', rel];
  if (base && head) return await git(['diff', ...common, base, head, ...paths], repoAbs);
  // A base ref pins the old side to that commit's tree instead of the index:
  // exactly what the tree-compare view shows.
  if (base) return await git(['diff', ...common, base, ...paths], repoAbs);
  return await git(['diff', ...common, ...(staged ? ['--cached'] : []), '--', rel], repoAbs);
}

// A ref is trusted only after git itself confirms it names a commit. The
// leading-dash rejection is not redundant with --end-of-options: the resolved
// ref is later spliced into OTHER argv positions (`git diff <ref>`) where a
// dash-shaped name could read as a flag.
async function resolveRef(repoAbs, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-')) return null;
  const r = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], repoAbs);
  if (r.code === 0) return r.out.trim();
  // A commit with no parent has nothing to diff against, so the graph sends
  // git's own empty tree as the base. That object peels to a tree and never to
  // a commit, which turned every first-commit diff into an unknown ref. Every
  // consumer of this function feeds the result to `git diff` or `git show`,
  // both of which take a tree-ish, so accepting one costs nothing.
  const t = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{tree}`], repoAbs);
  return t.code === 0 ? t.out.trim() : null;
}

// Which refs a graph walk starts from: everything (`--all`, the default), every
// local branch and HEAD (`scope=local`), or the branches named by `ref`, which
// is repeated. Names must be full and exist, so none can be read as an option or
// as a revision expression. They travel on stdin, so their number has no limit.
// `names` holds the same start points one by one, for lists that exclude them.
async function graphScope(repoAbs, params) {
  const asked = [...new Set(params.getAll('ref'))];
  if (!asked.length && params.get('scope') !== 'local') return { args: ['--all'], input: undefined, names: null };
  const r = await git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], repoAbs);
  if (r.code !== 0) return { error: (r.err || 'git for-each-ref failed').trim() };
  const known = r.out.split('\n').filter(Boolean);
  if (asked.length) {
    const have = new Set(known);
    const wrong = asked.find((name) => !have.has(name));
    if (wrong !== undefined) return { error: `unknown branch: ${wrong.slice(0, 200)}` };
    return { args: ['--stdin'], input: `${asked.join('\n')}\n`, names: asked };
  }
  // A branch without commits (`git switch --orphan`) leaves HEAD unresolvable.
  const head = (await git(['rev-parse', '--verify', '-q', 'HEAD'], repoAbs)).code === 0 ? ['HEAD'] : [];
  return { args: [...head, '--branches'], input: undefined, names: [...head, ...known.filter((name) => name.startsWith('refs/heads/'))] };
}

// Where the main line comes into a graph that may not list its tip: the first
// commit on main's first-parent path that the shown branches hold. Without it
// shared history would take the color and name of whichever branch is shown.
async function mainlineEntry(repoAbs, names, mainline) {
  const known = await git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], repoAbs);
  if (!known.out.split('\n').includes(mainline)) return '';
  const r = await git(['log', '--first-parent', '--format=%H %P', '--stdin'], repoAbs, [mainline, ...names.map((n) => `^${n}`), ''].join('\n'));
  if (r.code !== 0) return '';
  const last = r.out.trim().split('\n').pop();
  if (last) return last.split(' ')[1] ?? '';
  return (await git(['rev-parse', '--verify', '-q', mainline], repoAbs)).out.trim();
}

// The commit DAG, flat. Parents come back as shas rather than a nested shape
// because the lane layout on the client walks the list top-down anyway, and a
// tree would have to be flattened again to draw it.
//
// `--topo-order` rather than date order: a graph whose edges cross backwards in
// time is unreadable, and commit dates are attacker- and rebase-controlled
// anyway. `--all` so branches nobody has checked out still show up.
//
// With `find=1` it answers a different question: not the commits, but where the
// matches sit in the unfiltered walk, so the client can keep the whole graph on
// screen and highlight them.
async function apiGitLog(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const asked = Number(params.get('limit') ?? 400);
  const limit = Math.min(2000, Math.max(1, Number.isFinite(asked) ? asked : 400));
  // Paging is offset-based: `--topo-order` over the same refs yields the same
  // sequence every time, so page N+1 starts exactly where page N stopped as
  // long as nothing was committed in between (the graph reloads from the top
  // on every git-changed event for that reason).
  const skipAsked = Number(params.get('skip') ?? 0);
  const skip = Number.isFinite(skipAsked) ? Math.max(0, Math.floor(skipAsked)) : 0;
  // Filters. Each value travels as ONE argv element (`--grep=<v>`) or after
  // `--`, so no value can be read as a flag, and git runs without a shell.
  // `-F -i`: people type words, not regexes, and an unbalanced `(` in a
  // message search should find "fix(" rather than fail.
  const grep = (params.get('grep') ?? '').trim();
  const author = (params.get('author') ?? '').trim();
  const pathspec = (params.get('path') ?? '').trim();
  if ([grep, author, pathspec].some((v) => v.length > 500)) {
    return sendJson(res, 400, { error: 'filter too long' });
  }
  const filtered = !!(grep || author || pathspec);
  const scope = await graphScope(abs, params);
  if (scope.error) return sendJson(res, 400, { error: scope.error });
  if (params.get('find') === '1') return apiGitLogFind(res, abs, scope, { grep, author, pathspec, sha: params.get('sha') ?? '', mainline: params.get('mainline') ?? '' });
  const SEP = '\x1f';
  const FORMAT = `--format=%H${SEP}%P${SEP}%an${SEP}%ad${SEP}%D${SEP}%s`;
  const r = await git(
    [
      'log',
      ...scope.args,
      '--topo-order',
      `--max-count=${limit}`,
      ...(skip ? [`--skip=${skip}`] : []),
      '--date=short',
      // Full ref names: `%D` alone prints a local `feature/a` and a remote
      // `origin/a` in the same form.
      '--decorate=full',
      // With a path, `--parents` makes %P the REWRITTEN parents (the nearest
      // ancestor that also touched the path), which keeps the lanes connected.
      // A message or author match rewrites nothing, so those results come back
      // as a flat list and the client draws them without lanes.
      ...(pathspec ? ['--parents'] : []),
      ...(grep || author ? ['--fixed-strings', '--regexp-ignore-case'] : []),
      ...(grep ? [`--grep=${grep}`] : []),
      ...(author ? [`--author=${author}`] : []),
      FORMAT,
      '--',
      ...(pathspec ? [pathspec] : []),
    ],
    abs,
    scope.input,
  );
  // A path outside the repository is the user's typo, not a server fault.
  if (r.code !== 0 && filtered && (await git(['rev-parse', '--verify', '-q', 'HEAD'], abs)).code === 0) {
    return sendJson(res, 400, { error: (r.err || 'git log failed').trim() });
  }
  // An empty repository is not an error — it is a graph with nothing in it.
  if (r.code !== 0) {
    // "No commits yet" and "this is not a repository" look identical through
    // git log's exit code, and telling a user their history is empty when they
    // are simply pointed at the wrong folder sends them looking for the wrong
    // problem.
    if ((await git(['rev-parse', '--git-dir'], abs)).code !== 0) {
      return sendJson(res, 400, { error: 'not a git repository' });
    }
    const empty = (await git(['rev-parse', '--verify', '-q', 'HEAD'], abs)).code !== 0;
    if (!empty) return sendJson(res, 500, { error: r.err || 'git log failed' });
    return sendJson(res, 200, { commits: [], head: '', truncated: false });
  }
  const parse = (line) => {
    const [sha, parents, author, date, refs, subject] = line.split(SEP);
    return {
      sha,
      parents: parents ? parents.split(' ').filter(Boolean) : [],
      author,
      date,
      ...splitRefs(refs),
      subject,
    };
  };
  const commits = [];
  for (const line of r.out.split('\n')) if (line) commits.push(parse(line));
  // Plain text in the graph's search box may be a sha prefix rather than
  // words from a message. Resolved on its own and only for the first page, so
  // the client can pin that commit above whatever the message search found.
  let shaMatch = null;
  const shaQ = params.get('sha') ?? '';
  if (!skip && /^[0-9a-f]{4,40}$/i.test(shaQ)) {
    const one = await git(['log', '-1', '--date=short', '--decorate=full', FORMAT, '--end-of-options', `${shaQ}^{commit}`], abs);
    if (one.code === 0 && one.out.trim()) shaMatch = parse(one.out.trim());
    // Pinned only if the shown branches hold it; the search reports it otherwise.
    if (shaMatch && scope.names) {
      const outside = await git(['rev-list', '--max-count=1', '--stdin'], abs, [shaMatch.sha, ...scope.names.map((n) => `^${n}`), ''].join('\n'));
      if (outside.code !== 0 || outside.out.trim()) shaMatch = null;
    }
  }
  const mainline = params.get('mainline') ?? '';
  const mainEntry = !skip && scope.names && mainline ? await mainlineEntry(abs, scope.names, mainline) : undefined;
  const head = await git(['rev-parse', 'HEAD'], abs);
  return sendJson(res, 200, {
    commits,
    head: head.code === 0 ? head.out.trim() : '',
    truncated: commits.length === limit,
    skip,
    filtered,
    shaMatch,
    mainEntry,
  });
}

// `%D` is "HEAD -> main, origin/main, tag: v1": split here so the client
// renders badges instead of re-parsing a display string. Needs
// `--decorate=full`. `fullRefs` is the same list, same order, with the
// `refs/heads/` and `refs/remotes/` prefixes that say which kind each one is.
function splitRefs(text) {
  const fullRefs = text ? text.split(', ').filter(Boolean) : [];
  return {
    refs: fullRefs.map((ref) => ref.replace(/^(HEAD -> |tag: )?refs\/(?:heads|remotes|tags)\//, '$1')),
    fullRefs,
  };
}

// Past this many, the list of hidden matches is cut; the count stays exact.
const MAX_HIDDEN_MATCHES = 1000;

// Which branch to offer for a commit that the shown branches do not hold.
// `parentsOf` lists every hidden commit, children first. A descendant of a
// hidden commit is hidden too, so that list is enough to follow each branch.
// The offer is the branch whose own first-parent path has the commit: the main
// line, else the one with the nearest tip. A commit that only came in by a
// merge gets the first branch that contains it. `others`: more branches do.
async function hiddenBranches(repoAbs, parentsOf, mainline) {
  const r = await git(['for-each-ref', '--format=%(refname)%00%(refname:short)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes'], repoAbs);
  const branches = [];
  for (const line of r.out.split('\n')) {
    const [full, name, tip, symref] = line.split('\0');
    if (full && !symref && parentsOf.has(tip)) branches.push({ full, name, tip });
  }
  const main = branches.findIndex((b) => b.full === mainline);
  if (main > 0) branches.unshift(...branches.splice(main, 1));

  const own = new Map();
  const first = new Map();
  const last = new Map();
  branches.forEach((branch, i) => {
    if (!first.has(branch.tip)) first.set(branch.tip, i);
    last.set(branch.tip, i);
    let steps = branch.full === mainline ? -Infinity : 0;
    // Once another branch is at least as near, it is for the rest of the path.
    for (let at = branch.tip; parentsOf.has(at) && !(own.get(at)?.steps <= steps); at = parentsOf.get(at)[0]) {
      own.set(at, { branch, steps });
      steps++;
    }
  });
  for (const [commit, parents] of parentsOf) {
    if (!first.has(commit)) continue;
    for (const p of parents) {
      first.set(p, Math.min(first.get(p) ?? Infinity, first.get(commit)));
      last.set(p, Math.max(last.get(p) ?? -1, last.get(commit)));
    }
  }
  return (commit) => {
    const best = own.get(commit)?.branch ?? branches[first.get(commit)];
    return { branch: best ? { full: best.full, name: best.name } : null, others: first.get(commit) !== last.get(commit) };
  };
}

// Every match of a graph search with its position in the unfiltered walk that
// apiGitLog pages through. A sha prefix matches on its own, beside the text
// search, so pasting a sha finds the commit and any message that mentions it.
// The search covers every ref. Matches that the chosen branches do not hold
// come back apart, in `hidden`, described because the client has no row for them.
async function apiGitLogFind(res, abs, scope, { grep, author, pathspec, sha, mainline }) {
  const shaQ = /^[0-9a-f]{4,40}$/i.test(sha) ? sha.toLowerCase() : '';
  const walk = await git(['log', ...scope.args, '--topo-order', '--format=%H', '--'], abs, scope.input);
  if (walk.over) {
    return sendJson(res, 400, { error: 'This history is too long to mark matches in (about 400,000 commits). Use Filter instead.' });
  }
  if (walk.code !== 0) {
    // Same as the page walk: a repository without commits is not an error.
    const unborn =
      (await git(['rev-parse', '--git-dir'], abs)).code === 0 &&
      (await git(['rev-parse', '--verify', '-q', 'HEAD'], abs)).code !== 0;
    if (unborn) return sendJson(res, 200, { matches: [], total: 0, unreachable: '', hidden: [], hiddenTotal: 0 });
    return sendJson(res, 400, { error: (walk.err || 'git log failed').trim() });
  }
  const hits = new Set();
  if (grep || author || pathspec) {
    // No `--parents` here: it adds merges that only connect the matches, and
    // the full graph already has its own lines.
    const found = await git(
      [
        'log',
        '--all',
        '--format=%H',
        ...(grep || author ? ['--fixed-strings', '--regexp-ignore-case'] : []),
        ...(grep ? [`--grep=${grep}`] : []),
        ...(author ? [`--author=${author}`] : []),
        ...(pathspec ? ['--', pathspec] : []),
      ],
      abs,
    );
    if (found.code !== 0) return sendJson(res, 400, { error: (found.err || 'git log failed').trim() });
    for (const line of found.out.split('\n')) if (line) hits.add(line);
  }
  const order = walk.out.split('\n').filter(Boolean);
  const matches = [];
  let shaFound = false;
  order.forEach((commit, index) => {
    const bySha = !!shaQ && commit.startsWith(shaQ);
    if (bySha) shaFound = true;
    if (bySha || hits.has(commit)) matches.push({ sha: commit, index });
  });
  const outside = [];
  const parentsOf = new Map();
  if (scope.names && (hits.size || shaQ)) {
    const rest = await git(['log', '--all', '--topo-order', '--format=%H %P', '--stdin'], abs, `${scope.names.map((n) => `^${n}`).join('\n')}\n`);
    if (rest.code !== 0) return sendJson(res, 400, { error: rest.over ? 'This history is too long to search in hidden branches.' : (rest.err || 'git log failed').trim() });
    for (const line of rest.out.split('\n')) {
      if (!line) continue;
      const [commit, ...parents] = line.split(' ');
      parentsOf.set(commit, parents.filter(Boolean));
      const bySha = !!shaQ && commit.startsWith(shaQ);
      if (bySha) shaFound = true;
      if (bySha || hits.has(commit)) outside.push(commit);
    }
  }
  const hiddenTotal = outside.length;
  const hidden = [];
  if (hiddenTotal) {
    const branchOf = await hiddenBranches(abs, parentsOf, mainline);
    const r = await git(
      ['log', '--no-walk=unsorted', '--stdin', '--date=short', '--format=%H%x1f%ad%x1f%s'],
      abs,
      `${outside.slice(0, MAX_HIDDEN_MATCHES).join('\n')}\n`,
    );
    for (const line of r.out.split('\n')) {
      if (!line) continue;
      const [id, date, subject] = line.split('\x1f');
      hidden.push({ sha: id, date, subject, ...branchOf(id) });
    }
  }
  // A commit that exists but that no ref reaches (after an amend, say) has no
  // row to go to. Naming it lets the client explain that.
  let unreachable = '';
  if (shaQ && !shaFound) {
    const one = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${shaQ}^{commit}`], abs);
    if (one.code === 0) unreachable = one.out.trim();
  }
  return sendJson(res, 200, { matches, total: order.length, unreachable, hidden, hiddenTotal });
}

// One commit in full: the message body plus what it touched. Two spawns rather
// than one because a name-status listing and a formatted header cannot share a
// single --format without the client having to find the boundary between them.
async function apiGitCommit(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const sha = String(params.get('sha') ?? '').trim();
  // Anchored hex only: this string reaches a git argv, so a leading dash or a
  // rev-expression must never survive validation.
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) return sendJson(res, 400, { error: 'bad sha' });
  const SEP = '\x1f';
  const meta = await git(['show', '-s', '--date=iso', `--format=%H${SEP}%an${SEP}%ae${SEP}%ad${SEP}%P${SEP}%s${SEP}%b`, sha], abs);
  if (meta.code !== 0) return sendJson(res, 500, { error: meta.err || 'git show failed' });
  const [full, author, email, date, parents, subject, body] = meta.out.split(SEP);
  // --first-parent keeps a merge commit from listing every file on the branch
  // it absorbed; what a merge "changed" is what it changed relative to trunk.
  const ns = await git(['show', '--name-status', '--first-parent', '--format=', sha], abs);
  const files = [];
  for (const line of ns.out.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    // Renames arrive as "R096\told\tnew" — the path that matters is the last.
    files.push({
      status: parts[0][0],
      path: parts[parts.length - 1],
      from: parts.length > 2 ? parts[1] : undefined,
    });
  }
  return sendJson(res, 200, {
    sha: full,
    author,
    email,
    date,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    subject,
    body: (body ?? '').trim(),
    files,
  });
}

async function apiGitRefs(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  // One spawn, six NUL-separated fields per ref: the picker wants the same
  // subtitle a log view would show — who moved it, when, and what its tip says.
  const FIELDS = ['refname:short', 'refname', 'objectname:short', 'authorname', 'committerdate:relative', 'contents:subject', 'symref:short'];
  const r = await git(
    [
      'for-each-ref',
      '--sort=-committerdate',
      `--format=${FIELDS.map((f) => `%(${f})`).join('%00')}`,
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ],
    abs,
  );
  if (r.code !== 0) return sendJson(res, 500, { error: r.err || 'git for-each-ref failed' });
  const details = [];
  // Remote HEAD symrefs (`origin/HEAD -> origin/main`) name the branch the
  // remote calls its default: the base a PR would target.
  const remoteHeads = new Map();
  for (const line of r.out.split('\n')) {
    if (!line) continue;
    const [name, full, sha, author, when, subject, symref] = line.split('\0');
    if (symref && /^refs\/remotes\/[^/]+\/HEAD$/.test(full)) {
      remoteHeads.set(full.split('/')[2], symref);
      continue;
    }
    // `origin` alone is origin/HEAD's short name — an alias, not a pickable ref.
    if (!name || name === 'origin') continue;
    const kind = full.startsWith('refs/heads/') ? 'local' : full.startsWith('refs/tags/') ? 'tag' : 'remote';
    details.push({ name, full, kind, sha, author, when, subject });
  }
  // Kept beside `details` because the compare picker wants nothing but names.
  const refs = details.map((d) => d.name);
  const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], abs);
  const u = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], abs);
  const upstream = u.code === 0 ? u.out.trim() : '';
  // The default compare base is the repo's mainline, never "whichever other
  // ref moved last": that picks a scratch branch as often as not. Order:
  // origin's HEAD target, any remote's HEAD target, local main/master, their
  // origin copies, then the current branch's upstream.
  const has = new Set(refs);
  const defaultBase =
    [
      remoteHeads.get('origin'),
      ...remoteHeads.values(),
      'main',
      'master',
      'origin/main',
      'origin/master',
      upstream,
    ].find((x) => x && has.has(x)) ?? '';
  return sendJson(res, 200, {
    refs,
    details,
    head: head.code === 0 ? head.out.trim() : '',
    upstream,
    defaultBase,
  });
}

async function apiGitCompare(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const baseSha = await resolveRef(abs, params.get('base'));
  if (!baseSha) return sendJson(res, 400, { error: 'unknown ref' });
  // The incoming side. Absent means the working tree — the historical shape,
  // and the only one where restoring a file from the base is coherent.
  let headSha = '';
  if (params.get('head')) {
    headSha = await resolveRef(abs, params.get('head'));
    if (!headSha) return sendJson(res, 400, { error: 'unknown incoming ref' });
  }
  // Merge-base by default mirrors a PR review: only this branch's own work
  // shows up, not everything the base gained since. `mode=direct` compares
  // the trees head-on instead. The resolved sha is returned so every later
  // call (per-file diff, restore) pins to the SAME tree even if HEAD moves.
  let base = baseSha;
  // Git exits 1 for "no shared history" and higher for a real failure. Without
  // a split point the files fall back to a direct diff, so say why.
  let mergeBase = '';
  let unrelated = false;
  if (params.get('mode') !== 'direct') {
    const mb = await git(['merge-base', baseSha, headSha || 'HEAD'], abs);
    if (mb.code === 0) base = mergeBase = mb.out.trim();
    unrelated = mb.code === 1;
  }
  const d = await git(
    ['diff', '--no-color', '-M', '--name-status', '-z', base, ...(headSha ? [headSha] : []), '--'],
    abs,
  );
  if (d.code !== 0) return sendJson(res, 500, { error: d.err || 'git diff failed' });
  const files = [];
  const parts = d.out.split('\0');
  // With -z a rename or copy is three fields (`R087`, old, new); every other
  // status is two. `from` carries the old path so the diff can read it.
  for (let i = 0; i + 1 < parts.length && parts[i]; ) {
    const st = parts[i][0];
    if ((st === 'R' || st === 'C') && i + 2 < parts.length) {
      files.push({ status: st, path: parts[i + 2], from: parts[i + 1] });
      i += 3;
    } else {
      files.push({ status: st, path: parts[i + 1] });
      i += 2;
    }
  }
  // Commits in range, measured against the base ref itself (not the merge
  // base) so `behind` counts what the base gained since the fork.
  const tip = headSha || 'HEAD';
  let ahead = 0;
  let behind = 0;
  const lr = await git(['rev-list', '--left-right', '--count', `${baseSha}...${tip}`], abs);
  if (lr.code === 0) [behind, ahead] = lr.out.trim().split(/\s+/).map(Number);
  const MAX_COMMITS = 200;
  const commits = [];
  // Kept beside `commits`: seconds, to order the two sides against each other.
  const commitTimes = [];
  const lg = await git(
    ['log', `--max-count=${MAX_COMMITS}`, '--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s%x1f%ct', `${baseSha}..${tip}`],
    abs,
  );
  if (lg.code === 0) {
    for (const line of lg.out.split('\n')) {
      if (!line) continue;
      const [sha, short, author, when, subject] = line.split('\x1f');
      commits.push({ sha, short, author, when, subject });
      commitTimes.push(Number(line.slice(line.lastIndexOf('\x1f') + 1)));
    }
  }
  // The other side: what only the base has. First parents by default, so one
  // merged PR is one row; `behind` still counts every commit.
  const baseOnly = params.get('mode') === 'direct'
    ? { commits: [], truncated: false }
    : await graphCommits(abs, [...(params.get('baseLog') === 'all' ? [] : ['--first-parent']), `${tip}..${baseSha}`], 0, MAX_COMMITS);
  // Untracked files never show in a ref diff but ARE part of "my tree vs
  // base", so they are appended with the panel's usual U badge. With an
  // incoming ref pinned they are not part of the comparison at all.
  if (!headSha) {
    const u = await git(['ls-files', '--others', '--exclude-standard', '-z'], abs);
    if (u.code === 0) {
      for (const p of u.out.split('\0')) if (p) files.push({ status: 'U', path: p });
    }
  }
  return sendJson(res, 200, {
    base: params.get('base'),
    resolved: base,
    head: params.get('head') ?? '',
    resolvedHead: headSha,
    files,
    ahead,
    behind,
    commits,
    commitsTruncated: ahead > commits.length,
    commitTimes,
    mergeBase,
    unrelated,
    baseCommits: baseOnly.commits,
    baseCommitsTruncated: baseOnly.truncated,
  });
}

// Like resolveRef, but commits only: a log cannot start from a tree.
async function resolveCommit(repoAbs, ref) {
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || ref.includes('\0')) return null;
  const r = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], repoAbs);
  return r.code === 0 ? r.out.trim() : null;
}

// A page of commits in the shape /api/git/log uses, plus `at`, the commit time
// in seconds. `range` holds options and resolved shas, never raw input. Asks for
// one commit too many, so `truncated` is exact.
async function graphCommits(repoAbs, range, skip, limit) {
  const r = await git(
    [
      'log',
      '--topo-order',
      `--max-count=${limit + 1}`,
      `--skip=${skip}`,
      '--date=short',
      '--decorate=full',
      '--format=%H%x1f%P%x1f%an%x1f%ad%x1f%ct%x1f%D%x1f%s',
      ...range,
      '--',
    ],
    repoAbs,
  );
  if (r.code !== 0) return { commits: [], truncated: false, error: r.err || 'git log failed' };
  const commits = [];
  for (const line of r.out.split('\n')) {
    if (!line) continue;
    const [sha, parents, author, date, at, refs, ...subject] = line.split('\x1f');
    commits.push({
      sha,
      parents: parents.split(' ').filter(Boolean),
      author,
      date,
      at: Number(at),
      ...splitRefs(refs),
      subject: subject.join('\x1f'),
    });
  }
  return { commits: commits.slice(0, limit), truncated: commits.length > limit };
}

function pageOf(params, fallback) {
  const whole = (name, otherwise) => {
    const n = Math.floor(Number(params.get(name) || otherwise));
    return Number.isSafeInteger(n) ? n : otherwise;
  };
  return { limit: Math.min(2000, Math.max(1, whole('limit', fallback))), skip: Math.max(0, whole('skip', 0)) };
}

// "Main line only": the first-parent path of ONE ref. Together with --all,
// --first-parent would still start from every branch.
async function apiGitMainline(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const resolved = await resolveCommit(abs, params.get('base'));
  if (!resolved) return sendJson(res, 400, { error: 'unknown ref' });
  const { skip, limit } = pageOf(params, 400);
  const { commits, truncated, error } = await graphCommits(abs, ['--first-parent', resolved], skip, limit);
  if (error) return sendJson(res, 500, { error });
  return sendJson(res, 200, { base: params.get('base'), resolved, commits, skip, truncated });
}

// What a merge brought in: exactly `git log M^1..M`, so M itself is the first
// entry. An octopus merge gives one list for all its branches together.
async function apiGitMerged(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const asked = params.get('sha') ?? '';
  if (!/^[0-9a-f]{4,40}$/i.test(asked)) return sendJson(res, 400, { error: 'bad sha' });
  const sha = await resolveCommit(abs, asked);
  if (!sha) return sendJson(res, 400, { error: 'unknown commit' });
  const p = await git(['show', '-s', '--format=%P', sha], abs);
  if (p.code !== 0) return sendJson(res, 500, { error: p.err || 'git show failed' });
  const parents = p.out.trim().split(' ').filter(Boolean);
  if (parents.length < 2) return sendJson(res, 400, { error: 'not a merge commit' });
  const { skip, limit } = pageOf(params, 200);
  const range = `${parents[0]}..${sha}`;
  const [count, page] = await Promise.all([
    git(['rev-list', '--count', range, '--'], abs),
    graphCommits(abs, [range], skip, limit),
  ]);
  if (page.error || count.code !== 0) return sendJson(res, 500, { error: page.error || count.err || 'git rev-list failed' });
  return sendJson(res, 200, { sha, parents, total: Number(count.out), commits: page.commits, skip, truncated: page.truncated });
}

// Which branches hold a commit, and how it reached the base branch.
async function apiGitContains(res, params) {
  const abs = resolveSafe(params.get('repo') ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const asked = params.get('sha') ?? '';
  if (!/^[0-9a-f]{4,40}$/i.test(asked)) return sendJson(res, 400, { error: 'bad sha' });
  const sha = await resolveCommit(abs, asked);
  if (!sha) return sendJson(res, 400, { error: 'unknown commit' });
  const base = params.get('base') ?? '';
  const baseSha = base ? await resolveCommit(abs, base) : '';
  if (base && !baseSha) return sendJson(res, 400, { error: 'unknown ref' });
  const [b, reached] = await Promise.all([
    git(['for-each-ref', `--contains=${sha}`, '--format=%(refname)%00%(refname:short)%00%(symref)', 'refs/heads', 'refs/remotes'], abs),
    baseSha ? reachedThrough(abs, sha, baseSha) : null,
  ]);
  if (b.code !== 0) return sendJson(res, 500, { error: b.err || 'git for-each-ref failed' });
  const branches = [];
  for (const line of b.out.split('\n')) {
    if (!line) continue;
    const [full, name, symref] = line.split('\0');
    // origin/HEAD is another name for a branch that is listed anyway.
    if (!symref) branches.push({ name, full, kind: full.startsWith('refs/heads/') ? 'local' : 'remote' });
  }
  return sendJson(res, 200, { sha, branches, base, reached });
}

// `--ancestry-path` leaves only commits that descend from `sha`. Following
// first parents down from the base inside that set, the last one is the commit
// that brought `sha` in. If its own first parent is `sha`, nothing merged it:
// it was made on the base branch, or fast-forwarded or squashed onto it.
async function reachedThrough(repoAbs, sha, baseSha) {
  if (sha === baseSha) return { how: 'direct', merge: null };
  const r = await git(['log', '--ancestry-path', '--format=%H %P', `${sha}..${baseSha}`, '--'], repoAbs);
  // A history past git()'s output limit: say "unknown", not "not reached".
  if (r.code !== 0) return { how: 'unknown', merge: null };
  const firstParent = new Map();
  for (const line of r.out.split('\n')) {
    const [commit, parent] = line.split(' ');
    if (commit) firstParent.set(commit, parent);
  }
  if (!firstParent.has(baseSha)) return { how: 'none', merge: null };
  let at = baseSha;
  while (firstParent.has(firstParent.get(at))) at = firstParent.get(at);
  if (firstParent.get(at) === sha) return { how: 'direct', merge: null };
  const { commits } = await graphCommits(repoAbs, [at], 0, 1);
  return commits.length ? { how: 'merge', merge: commits[0] } : { how: 'unknown', merge: null };
}

// One file's content as git has it, for the editor's inline change gutter and
// (with an explicit stage) for the three-way merge view. The repo is derived
// from the file rather than passed in: the editor knows which file it has open
// and nothing else, and asking it to also work out which checkout that file
// belongs to would duplicate what the CLI already does correctly.
async function apiGitShow(res, params) {
  const abs = resolveSafe(params.get('path'));
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  const top = await git(['rev-parse', '--show-toplevel'], path.dirname(abs));
  if (top.code !== 0) return sendJson(res, 200, { tracked: false, reason: 'not a git repository' });
  const repoAbs = top.out.trim();
  const rel = path.relative(repoAbs, abs);
  if (!rel || rel.startsWith('..')) return sendJson(res, 400, { error: 'path escapes repo' });

  // An explicit stage wins: 1/2/3 are the conflict stages (base, ours, theirs)
  // that the three-way view is built from, 0 is the ordinary index entry.
  // Otherwise the index is tried first and HEAD is the fallback, which is what
  // makes the gutter mark UNSTAGED work only — stage a hunk and it stops being
  // marked, exactly as VS Code behaves.
  const stage = params.get('stage');
  const ref = params.get('ref');
  let specs;
  if (stage) {
    if (!/^[0-3]$/.test(stage)) return sendJson(res, 400, { error: 'bad stage' });
    specs = [[`:${stage}:${rel}`, `stage${stage}`]];
  } else if (ref) {
    const sha = await resolveRef(repoAbs, ref);
    if (!sha) return sendJson(res, 400, { error: 'unknown ref' });
    specs = [[`${sha}:${rel}`, ref]];
  } else {
    specs = [[`:0:${rel}`, 'index'], [`HEAD:${rel}`, 'HEAD']];
  }

  for (const [spec, source] of specs) {
    const r = await git(['show', spec], repoAbs);
    if (r.code !== 0) continue;
    // A NUL byte is git's own binary heuristic, and the only test that matters
    // here: neither the gutter nor the merge view can display bytes.
    if (r.out.includes('\0')) return sendJson(res, 200, { tracked: true, binary: true, source });
    return sendJson(res, 200, { tracked: true, binary: false, source, path: rel, content: r.out });
  }
  // Untracked, or added since the ref asked for — nothing to compare against.
  return sendJson(res, 200, { tracked: false, reason: 'no such object' });
}

// --incremental rather than --line-porcelain: the same information, but each
// commit's metadata is emitted once instead of once per line. On a file where
// a handful of commits own everything — which is most files — that repetition
// is the bulk of the output.
//
// The wire shape keeps the same economy: commits are deduplicated into a list
// and each line carries an index into it, so a thousand-line file blamed to
// five commits sends five commit records rather than a thousand.
function parseBlameIncremental(out) {
  const commits = [];
  const seen = new Map();
  const lines = [];
  let cur = null;
  for (const raw of out.split('\n')) {
    if (!raw) continue;
    // Every group starts with <sha> <orig-line> <final-line> <line-count>;
    // the metadata lines that follow belong to it, and appear only the first
    // time that commit is named.
    const head = /^([0-9a-f]{40}) \d+ (\d+) (\d+)$/.exec(raw);
    if (head) {
      const sha = head[1];
      let i = seen.get(sha);
      if (i === undefined) {
        i = commits.length;
        seen.set(sha, i);
        commits.push({
          sha,
          short: sha.slice(0, 8),
          // All-zero is git's marker for a line that exists only in the
          // working tree. It has no author or message of its own to report.
          uncommitted: /^0+$/.test(sha),
          author: '',
          authorTime: 0,
          summary: '',
        });
      }
      cur = commits[i];
      const final = Number(head[2]);
      const count = Number(head[3]);
      for (let k = 0; k < count; k++) lines[final - 1 + k] = i;
      continue;
    }
    if (!cur) continue;
    const sp = raw.indexOf(' ');
    const key = sp < 0 ? raw : raw.slice(0, sp);
    const val = sp < 0 ? '' : raw.slice(sp + 1);
    if (key === 'author' && !cur.author) cur.author = val;
    else if (key === 'author-time' && !cur.authorTime) cur.authorTime = Number(val) * 1000;
    else if (key === 'summary' && !cur.summary) cur.summary = val;
  }
  return { commits, lines };
}

async function apiGitBlame(res, params) {
  const abs = resolveSafe(params.get('path'));
  if (!abs) return sendJson(res, 400, { error: 'path escapes root' });
  const top = await git(['rev-parse', '--show-toplevel'], path.dirname(abs));
  if (top.code !== 0) return sendJson(res, 200, { tracked: false, reason: 'not a git repository' });
  const repoAbs = top.out.trim();
  const rel = path.relative(repoAbs, abs);
  if (!rel || rel.startsWith('..')) return sendJson(res, 400, { error: 'path escapes repo' });

  // --root so the first commit is reported like any other rather than as a
  // boundary with its metadata suppressed.
  const r = await git(['blame', '--incremental', '--root', '--', rel], repoAbs);
  // A file git has never seen is the ordinary case here, not an error: the
  // gutter simply stays empty for it.
  if (r.code !== 0) return sendJson(res, 200, { tracked: false, reason: r.over ? 'blame output too large' : r.err || 'no blame for this path' });
  const { commits, lines } = parseBlameIncremental(r.out);
  return sendJson(res, 200, { tracked: true, path: rel, commits, lines });
}

async function apiGitRepos(res, params) {
  // `base` is the workspace the client has open (the same value the explorer
  // and quick-open are anchored to). Absent means the whole start directory.
  // Repo ids take whatever shape toClientPath gives them — relative to the
  // start directory inside it, absolute outside — and status, diff and action
  // all resolve them back through resolveSafe, which accepts both.
  const asked = resolveSafe(params?.get('base') || '.');
  if (!asked) return sendJson(res, 400, { error: 'base escapes root' });
  // Git reports the real path of every worktree it knows about, while the scan
  // walks the path as written. Through a symlinked workspace the two spellings
  // disagree and one directory comes back twice under two different ids, so
  // the walk is pinned to git's spelling before either of them starts.
  let baseAbs = asked;
  try {
    baseAbs = await fs.realpath(asked);
  } catch {
    // unresolvable as written — leave it, and let the one place that can say
    // why report it
  }
  const repos = [];
  const listed = new Set();
  const owners = new Set();

  const describe = async (abs, extra) => {
    listed.add(abs);
    const rel = toClientPath(abs);
    const st = await gitStatus(abs);
    if (st.code !== 0 && !st.out) {
      // Every row carries the same fields whether or not git would answer, so
      // a client can read `branch` or `changes` off any of them without first
      // working out which of several shapes it was handed.
      repos.push({ repo: rel, branch: '', ahead: 0, behind: 0, changes: 0, error: st.err || 'git status failed', ...extra });
      return;
    }
    const s = parseStatus(st.out);
    repos.push({ repo: rel, branch: s.branch, upstream: s.upstream, ahead: s.ahead, behind: s.behind, changes: s.files.length, ...extra });
  };

  // The panels ask about the open workspace and want the cheap default scan.
  // The "open a repository" picker asks the same question of a whole tree and
  // wants to see everything in it, so it may buy more depth — capped, because
  // an unbounded walk of a home directory is a different kind of request.
  // Absent, not zero: Number(null) is 0, which would quietly turn every
  // panel's ordinary scan into a look at the anchor and nothing else.
  const askedDepth = Number(params?.get('depth'));
  const wanted = Number.isFinite(askedDepth) && params?.get('depth') ? Math.min(6, Math.max(0, askedDepth)) : 2;
  // A base outside the served root is a starting point the caller chose, and
  // every level of it costs a synchronous `git status` per checkout found. The
  // deep scan exists for the picker walking the workspace it was given.
  const depth = insideRoot(baseAbs) ? wanted : Math.min(2, wanted);

  // A workspace its enclosing repo ignores is not part of that repo's work
  // (wsIgnoredByParent): no climb, so the panel shows the repos inside it, or
  // "no repository", rather than the enclosing repo's whole status.
  for (const hit of await findRepos(baseAbs, depth, !await wsIgnoredByParent(baseAbs))) {
    const { abs, kind, name, gitdir, owner } = hit;
    // A submodule whose git directory is absent is not a repository this
    // server can do anything with, and it is emphatically not a worktree to be
    // repaired. Say which of the two it is instead of forwarding git's fatal.
    if (kind === 'submodule' && !hit.alive) {
      listed.add(abs);
      repos.push({
        repo: toClientPath(abs),
        branch: '',
        ahead: 0,
        behind: 0,
        changes: 0,
        kind: 'submodule',
        gitdir,
        error: `submodule checkout — its git directory ${gitdir} is not present; run \`git submodule update --init\` in the superproject`,
      });
      continue;
    }
    if (kind === 'worktree-broken') {
      // Finding the owner is worth doing; putting the link back is not this
      // server's to do. The search below only reads — it works out which
      // repository this checkout belongs to so the message can name the exact
      // command. Repairing would rewrite two files in a repository nobody
      // pointed this scan at, on an unauthenticated GET, off the back of an
      // inference; and a wrong inference de-registers a worktree that was
      // perfectly healthy. One command typed in a terminal is a small price
      // for never being able to do that.
      const ownerAbs = hit.stale === 'back' && owner ? owner : await findWorktreeOwner(abs, name, owner);
      const fix = ownerAbs ? `git -C "${ownerAbs}" worktree repair "${abs}"` : '';
      listed.add(abs);
      repos.push({
        repo: toClientPath(abs),
        branch: '',
        ahead: 0,
        behind: 0,
        changes: 0,
        kind: 'worktree-broken',
        worktree: name,
        gitdir,
        // Kept apart from the prose so a client can offer it as something to
        // copy rather than something to retype out of the middle of a
        // sentence.
        ...(fix ? { fix } : {}),
        error: ownerAbs
          ? hit.stale === 'back'
            ? `${toClientPath(ownerAbs)} no longer registers this directory as its worktree "${name}" — this checkout was moved after the link was made. Git will not open it until the link is put back.`
            : `The git directory this worktree points at (${gitdir}) is gone. It belongs to ${toClientPath(ownerAbs)}, which moved after the link was made.`
          : `The git directory this worktree points at (${gitdir}) is gone, and no repository nearby registers a worktree named "${name}". Repair it from the repository that owns it: git -C <that repository> worktree repair "${abs}"`,
      });
      continue;
    }
    if (kind === 'worktree' && owner) owners.add(owner);
    await describe(abs, {
      kind,
      ...(kind === 'worktree' && owner ? { worktree: name, group: toClientPath(owner) } : {}),
    });
  }

  // A worktree on its own is one branch of a repository presented as if it
  // were the whole of it. The checkout that owns it and its sibling worktrees
  // come along so the picker can show the repository entire — flagged
  // `related`, because they are the context around the workspace rather than
  // the thing the workspace was opened on, and a client that wants a quiet
  // list should be able to fold them away without guessing which is which.
  for (const ownerAbs of owners) {
    if (!insideRoot(ownerAbs)) continue;
    const group = toClientPath(ownerAbs);
    if (!listed.has(ownerAbs)) await describe(ownerAbs, { kind: 'repo', group, related: true });
    for (const wt of await listWorktrees(ownerAbs)) {
      if (wt.prunable || wt.abs === ownerAbs || listed.has(wt.abs) || !insideRoot(wt.abs)) continue;
      await describe(wt.abs, { kind: 'worktree', worktree: path.basename(wt.abs), group, related: true });
    }
  }

  return sendJson(res, 200, { repos });
}

// Git's unmerged index states as porcelain reports them, both letters read
// together: 'UU' is both sides editing, 'DD' both deleting, 'AU' ours adding
// while theirs never had the file. What they share is that the index holds
// more than one version, which is the only thing the caller needs to know.
const UNMERGED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

async function apiGitStatus(res, params) {
  const repoRel = params.get('repo') ?? '.';
  const abs = resolveSafe(repoRel);
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const st = await gitStatus(abs);
  if (st.code !== 0 && !st.out) return sendJson(res, 400, { error: st.err || 'not a git repository' });
  const s = parseStatus(st.out);

  // One worktree change and one index change for the same file are two
  // separate rows in the UI, exactly as VS Code shows them — so a file with
  // XY = 'MM' appears under both Staged and Changes.
  const staged = [];
  const changes = [];
  // A file mid-merge belongs to neither group. Its index entry is three
  // competing versions rather than one staged change, so the Stage and
  // Discard buttons the other two groups carry would offer the wrong verbs
  // for it — the only useful action is to resolve it.
  const conflicts = [];
  for (const f of s.files) {
    if (f.x === '?' ) {
      changes.push({ path: f.path, status: 'U', untracked: true });
      continue;
    }
    if (UNMERGED.has(`${f.x}${f.y}`)) {
      conflicts.push({ path: f.path, status: `${f.x}${f.y}` });
      continue;
    }
    if (f.x !== ' ' && f.x !== '?') staged.push({ path: f.path, status: f.x, orig: f.orig });
    if (f.y !== ' ') changes.push({ path: f.path, status: f.y, untracked: false });
  }
  // A merge, rebase, cherry-pick or revert in progress is invisible in
  // porcelain output; see gitOperation. `merging` stays for pages built
  // against an older server, which only know that one.
  const { operation, step: operationStep, gitPath } = await gitOperation(abs);
  const merging = operation === 'merge';
  let mergeMessage = '';
  if (merging) {
    const msgPath = await gitPath('MERGE_MSG');
    // The message git would have opened an editor with, which is exactly the
    // default the commit box should offer. Its trailing comment block is the
    // conflict advice, not part of the message.
    const raw = msgPath ? await fs.readFile(msgPath, 'utf8').catch(() => '') : '';
    mergeMessage = raw.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim();
  }
  // Short shas for the merge editor's pane headers (Current, Incoming, Base).
  // Asked only while something is unmerged, so an ordinary status refresh
  // spawns no extra git processes. The incoming side is whichever operation
  // left the conflict: a merge, a cherry-pick, a revert or a rebase step.
  let conflictShas = null;
  if (conflicts.length) {
    const short = async (ref) => {
      const r = await git(['rev-parse', '--short', '--verify', '--quiet', ref], abs);
      return r.code === 0 ? r.out.trim() : '';
    };
    let incomingRef;
    for (const r of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD']) {
      if (await short(r)) { incomingRef = r; break; }
    }
    const mb = incomingRef ? await git(['merge-base', 'HEAD', incomingRef], abs) : null;
    conflictShas = {
      current: await short('HEAD'),
      incoming: incomingRef ? await short(incomingRef) : '',
      base: mb && mb.code === 0 ? await short(mb.out.trim()) : '',
    };
  }
  return sendJson(res, 200, {
    repo: repoRel,
    branch: s.branch,
    upstream: s.upstream,
    ahead: s.ahead,
    behind: s.behind,
    empty: !!s.empty,
    staged,
    changes,
    conflicts,
    merging,
    mergeMessage,
    operation,
    operationStep,
    conflictShas,
  });
}

async function apiGitDiff(res, params) {
  const repoRel = params.get('repo') ?? '.';
  const abs = resolveSafe(repoRel);
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  const rel = cleanRepoPath(params.get('path'));
  if (!rel) return sendJson(res, 400, { error: 'bad path' });
  const staged = params.get('staged') === '1';
  const untracked = params.get('untracked') === '1';
  let base;
  if (params.get('base')) {
    base = await resolveRef(abs, params.get('base'));
    if (!base) return sendJson(res, 400, { error: 'unknown ref' });
  }
  // `to` pins the new side as well. Only meaningful alongside a base: on its
  // own it would mean "working tree vs a commit", which is `base` reversed.
  let to;
  if (params.get('to')) {
    if (!base) return sendJson(res, 400, { error: 'to requires base' });
    to = await resolveRef(abs, params.get('to'));
    if (!to) return sendJson(res, 400, { error: 'unknown ref' });
  }

  // Old path of a rename; only meaningful against a pinned base.
  let from;
  if (params.get('from')) {
    if (!base) return sendJson(res, 400, { error: 'from requires base' });
    from = cleanRepoPath(params.get('from'));
    if (!from) return sendJson(res, 400, { error: 'bad from path' });
  }
  const d = await rawDiff(abs, rel, staged, untracked, base, to, from);
  if (d.code === -1) return sendJson(res, 500, { error: d.err });
  if (/^Binary files /m.test(d.out) || /^GIT binary patch/m.test(d.out)) {
    return sendJson(res, 200, { path: rel, staged, binary: true, hunks: [] });
  }
  if (d.out.length > 2 * 1024 * 1024) {
    return sendJson(res, 200, { path: rel, staged, tooBig: true, hunks: [] });
  }
  return sendJson(res, 200, { path: rel, staged, untracked, readOnly: !!to, hunks: parseDiff(d.out) });
}

// Compare two arbitrary inputs. There is no repo and no index here, so this
// leans on `git diff --no-index` — the exact call an untracked file already
// goes through, which means the output lands in parseDiff unchanged and the
// browser renders it with the component it already has. --no-index exits 1
// whenever the inputs differ, so the exit code is not an error signal.
// Resolve the two sides of a compare down to real files. A side that exists
// only in the browser — an unsaved buffer, pasted text — has nothing for git to
// read, so it is given a file for the length of the request. Both sides can be
// in memory at once (a scratch buffer against the clipboard), which is why the
// temporary names are prefixed rather than borrowed wholesale.
async function compareSides(body) {
  const leftMem = typeof body.leftText === 'string';
  const rightMem = typeof body.rightText === 'string';
  let leftAbs = null;
  let rightAbs = null;
  if (!leftMem) {
    leftAbs = resolveSafe(body.leftPath);
    if (!leftAbs) return { error: 'left path escapes root' };
  }
  if (!rightMem) {
    rightAbs = resolveSafe(body.rightPath);
    if (!rightAbs) return { error: 'right path escapes root' };
  }
  let dir = null;
  if (leftMem || rightMem) {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gmd-cmp-'));
    // Both columns keep the basename of whichever side is a real file, so that
    // anything keying off the extension treats them as the same kind of
    // document. With neither side on disk there is nothing to borrow.
    const name = path.basename(leftAbs ?? rightAbs ?? 'compared.txt');
    if (leftMem) {
      leftAbs = path.join(dir, `a-${name}`);
      await fs.writeFile(leftAbs, body.leftText, 'utf8');
    }
    if (rightMem) {
      rightAbs = path.join(dir, `b-${name}`);
      await fs.writeFile(rightAbs, body.rightText, 'utf8');
    }
  }
  // git needs a working directory that exists; with the left side in memory,
  // the temporary one is the only directory guaranteed to.
  return { leftAbs, rightAbs, dir, cwd: leftMem ? dir : path.dirname(leftAbs) };
}

async function apiDiffCompare(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const s = await compareSides(body);
  if (s.error) return sendJson(res, 400, { error: s.error });
  const subject = body.leftPath ?? body.rightPath ?? '';

  try {
    const d = await git(
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U3', '--', s.leftAbs, s.rightAbs],
      s.cwd,
    );
    if (d.code === -1) return sendJson(res, 500, { error: d.err });
    if (/^Binary files /m.test(d.out) || /^GIT binary patch/m.test(d.out)) {
      return sendJson(res, 200, { path: subject, binary: true, hunks: [] });
    }
    if (d.out.length > 2 * 1024 * 1024) {
      return sendJson(res, 200, { path: subject, tooBig: true, hunks: [] });
    }
    return sendJson(res, 200, { path: subject, hunks: parseDiff(d.out) });
  } finally {
    if (s.dir) await fs.rm(s.dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Apply one hunk (or the selected lines of it) of an arbitrary compare onto
// one of its own sides — VS Code's per-change arrows. The diff is recomputed
// here so the patch always matches the files as they are right now; a stale
// browser view surfaces as git rejecting the patch, never as silent
// corruption.
async function apiDiffApply(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const s = await compareSides(body);
  if (s.error) return sendJson(res, 400, { error: s.error });
  const target = body.target === 'right' ? 'right' : 'left';
  // Queued with the repository's writes: the diff and the apply must see the
  // same file, or a second click patches lines the first one moved.
  return gitExclusive(s.cwd, () => diffApply(res, body, s, target));
}

async function diffApply(res, body, s, target) {
  try {
    // A side held in the browser has no file behind it to rewrite. The editor
    // owns that text and applies the change to itself instead.
    if (typeof (target === 'right' ? body.rightText : body.leftText) === 'string') {
      return sendJson(res, 400, { error: 'that side is not a file on disk' });
    }
    const d = await git(
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U3', '--', s.leftAbs, s.rightAbs],
      s.cwd,
    );
    if (d.code === -1) return sendJson(res, 500, { error: d.err });
    const hunks = parseDiff(d.out);
    const hunk = hunks[body.hunk ?? -1];
    if (!hunk) return sendJson(res, 409, { error: 'hunk no longer exists — refresh' });
    const sel = new Set(
      Array.isArray(body.lines) && body.lines.length
        ? body.lines
        : hunk.lines.map((l, i) => (l.t === '+' || l.t === '-' ? i : -1)).filter((i) => i >= 0),
    );
    if (!hunk.lines.some((l, i) => (l.t === '+' || l.t === '-') && sel.has(i))) {
      return sendJson(res, 400, { error: 'selection contains no changed lines' });
    }
    // The diff reads left→right, so making the LEFT file match the right is a
    // forward apply and making the RIGHT file match the left is a reverse one.
    // buildPatch's demotion rules key off the same flag, so the patch is built
    // against whichever side it will be matched with.
    const targetAbs = target === 'right' ? s.rightAbs : s.leftAbs;
    const reverse = target === 'right';
    const patch = buildPatch(path.basename(targetAbs), hunk, sel, reverse);
    const args = ['apply', '--unidiff-zero', '--whitespace=nowarn'];
    if (reverse) args.push('--reverse');
    args.push('-');
    // cwd = the target's directory + headers naming its basename: git's
    // default -p1 strip lands on the right file with no repo involved.
    const r = await git(args, path.dirname(targetAbs), patch);
    return r.code === 0
      ? sendJson(res, 200, { ok: true })
      : sendJson(res, 409, { error: r.err || 'patch does not apply — refresh' });
  } finally {
    if (s.dir) await fs.rm(s.dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function apiGitAction(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString('utf8'));
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const abs = resolveSafe(body.repo ?? '.');
  if (!abs) return sendJson(res, 400, { error: 'repo escapes root' });
  // These queue only their pull and the reads that choose the branch (below).
  if (['fetch', 'pull', 'push', 'sync'].includes(body.op)) return gitAction(res, body, abs);
  return gitExclusive(abs, () => gitAction(res, body, abs));
}

async function gitAction(res, body, abs) {
  const paths = (body.paths ?? []).map(cleanRepoPath).filter(Boolean);
  const fail = (r) => sendJson(res, 400, { error: r.err || `git exited ${r.code}` });

  switch (body.op) {
    case 'checkout': {
      const ref = String(body.ref ?? '').trim();
      if (!ref) return sendJson(res, 400, { error: 'no ref' });
      // Checking out `origin/foo` verbatim detaches HEAD, which is almost never
      // what picking a remote branch is meant to do. Create the local tracking
      // branch instead — unless one already exists under that name.
      const m = /^([^/]+)\/(.+)$/.exec(ref);
      const isRemote = !!m && (await git(['rev-parse', '--verify', '-q', `refs/remotes/${ref}`], abs)).code === 0;
      const localExists = !!m && (await git(['rev-parse', '--verify', '-q', `refs/heads/${m[2]}`], abs)).code === 0;
      const r = await git(isRemote && !localExists ? ['checkout', '-b', m[2], '--track', ref] : ['checkout', ref], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'branch': {
      const name = String(body.name ?? '').trim();
      if (!name) return sendJson(res, 400, { error: 'no branch name' });
      const from = String(body.from ?? '').trim();
      const r = await git(from ? ['checkout', '-b', name, from] : ['checkout', '-b', name], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'detach': {
      const ref = String(body.ref ?? '').trim();
      if (!ref) return sendJson(res, 400, { error: 'no ref' });
      const r = await git(['checkout', '--detach', ref], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'stage': {
      if (!paths.length) return sendJson(res, 400, { error: 'no paths' });
      const r = await git(['add', '-A', '--', ...paths], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'unstage': {
      if (!paths.length) return sendJson(res, 400, { error: 'no paths' });
      // `reset HEAD` is the universal form, but it needs a HEAD to exist — in a
      // repo with no commits yet the only way to unstage is rm --cached.
      const hasHead = (await git(['rev-parse', '--verify', '-q', 'HEAD'], abs)).code === 0;
      const r = hasHead
        ? await git(['reset', '-q', 'HEAD', '--', ...paths], abs)
        : await git(['rm', '--cached', '-q', '-r', '--', ...paths], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'discard': {
      if (!paths.length) return sendJson(res, 400, { error: 'no paths' });
      for (const p of paths) {
        // A file git has never seen cannot be checked out; discarding it means
        // deleting it, which is what VS Code does too.
        const tracked = (await git(['ls-files', '--error-unmatch', '--', p], abs)).code === 0;
        if (tracked) {
          const r = await git(['checkout', '-q', '--', p], abs);
          if (r.code !== 0) return fail(r);
        } else {
          await fs.rm(path.join(abs, p), { recursive: true, force: true });
        }
      }
      return sendJson(res, 200, { ok: true });
    }
    case 'apply': {
      // Line-level stage / unstage / revert. The client sends the hunk index
      // and which of its lines are selected; the diff is recomputed here so the
      // patch is always built against the tree as it is right now.
      const rel = cleanRepoPath(body.path);
      if (!rel) return sendJson(res, 400, { error: 'bad path' });
      // A two-ref diff describes neither the index nor the working tree, so
      // there is no coherent target to stage into or restore from.
      if (body.to) return sendJson(res, 400, { error: 'two-ref diffs are read-only' });
      const mode = body.mode ?? 'stage';
      let base;
      if (body.base) {
        // Stage/unstage are index-relative and meaningless against a pinned
        // tree; only restore-to-base (a reverse apply) is coherent here.
        if (mode !== 'revert') return sendJson(res, 400, { error: 'base diffs only support revert' });
        base = await resolveRef(abs, body.base);
        if (!base) return sendJson(res, 400, { error: 'unknown ref' });
      }
      const fromIndex = mode === 'unstage';
      const d = await rawDiff(abs, rel, fromIndex, !!body.untracked, base);
      if (d.code === -1) return sendJson(res, 500, { error: d.err });
      const hunks = parseDiff(d.out);
      const hunk = hunks[body.hunk ?? -1];
      if (!hunk) return sendJson(res, 409, { error: 'hunk no longer exists — refresh' });
      const sel = new Set(
        Array.isArray(body.lines) && body.lines.length
          ? body.lines
          : hunk.lines.map((l, i) => (l.t === '+' || l.t === '-' ? i : -1)).filter((i) => i >= 0),
      );
      // A selection containing no +/- line produces a context-only hunk, which
      // git rejects as a corrupt patch. Say so plainly instead.
      if (!hunk.lines.some((l, i) => (l.t === '+' || l.t === '-') && sel.has(i))) {
        return sendJson(res, 400, { error: 'selection contains no changed lines' });
      }
      const patch = buildPatch(rel, hunk, sel, mode !== 'stage');
      const args = ['apply', '--unidiff-zero', '--whitespace=nowarn'];
      if (mode === 'stage') args.push('--cached');
      if (mode === 'unstage') args.push('--cached', '--reverse');
      if (mode === 'revert') args.push('--reverse');
      args.push('-');
      const r = await git(args, abs, patch);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : fail(r);
    }
    case 'commit': {
      const msg = String(body.message ?? '').trim();
      if (!msg && !body.amend) return sendJson(res, 400, { error: 'empty commit message' });
      const args = ['commit'];
      if (body.amend) args.push('--amend');
      // An amend with an empty box keeps the previous message, as in VS Code.
      if (msg) args.push('-m', msg);
      else args.push('--no-edit');
      // With paths, only those go into the commit and anything else already
      // staged stays staged, which is what committing from one file's diff means.
      if (paths.length) args.push('--only', '--', ...paths);
      const r = await git(args, abs);
      if (r.code !== 0) return sendJson(res, 400, { error: (r.err || r.out || 'commit failed').split('\n')[0] });
      return sendJson(res, 200, { ok: true, detail: r.out.split('\n')[0] });
    }
    case 'continue':
    case 'abort': {
      // The operation is named by the caller and checked against what git says
      // now, so a panel left showing a rebase that already finished cannot
      // abort whatever was started since.
      const { operation } = await gitOperation(abs);
      if (!operation) return sendJson(res, 400, { error: 'nothing is in progress' });
      if (body.operation && body.operation !== operation) {
        return sendJson(res, 409, { error: `a ${operation} is in progress, not a ${body.operation}; refresh and try again` });
      }
      const r = await gitRun([operation, `--${body.op}`], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true, detail: r.out.split('\n')[0] }) : sendJson(res, 400, { error: gitError(r) });
    }
    case 'fetch': {
      const r = await gitRun(['fetch'], abs);
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : sendJson(res, 400, { error: gitError(r) });
    }
    case 'pull':
    case 'push':
    case 'sync': {
      // Read in turn: a checkout still running is about to change the branch.
      const { branch, hasUpstream, pulled, ahead } = await gitExclusive(abs, async () => {
        const head = await git(['symbolic-ref', '--short', '-q', 'HEAD'], abs);
        const branch = head.code === 0 ? head.out.trim() : '';
        const hasUpstream = !!branch && (await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], abs)).code === 0;
        if (!hasUpstream || body.op === 'push') return { branch, hasUpstream };
        const pulled = await gitRun(['pull'], abs);
        const ahead = pulled.code === 0 && body.op === 'sync' ? await git(['rev-list', '--count', '@{u}..HEAD'], abs) : null;
        return { branch, hasUpstream, pulled, ahead };
      });
      if (!branch) return sendJson(res, 400, { error: 'HEAD is detached; check out a branch first' });
      const push = async () => {
        if (hasUpstream) return gitRun(['push'], abs);
        // A branch nobody has pushed yet. With exactly one remote there is only
        // one place it can go, so publish it there and remember the upstream,
        // as VS Code's Publish Branch does. With several, picking one would be
        // a guess about where someone's work belongs.
        const remotes = (await git(['remote'], abs)).out.split('\n').filter(Boolean);
        if (remotes.length === 1) return gitRun(['push', '-u', remotes[0], branch], abs);
        return {
          code: 1,
          out: '',
          err: remotes.length
            ? `${branch} has no upstream and there are ${remotes.length} remotes (${remotes.join(', ')}); publish it once from a terminal with git push -u <remote> ${branch}`
            : 'this repository has no remote to push to',
        };
      };
      if (body.op === 'push') {
        const r = await push();
        return r.code === 0 ? sendJson(res, 200, { ok: true }) : sendJson(res, 400, { error: gitError(r) });
      }
      if (!hasUpstream && body.op === 'pull') return sendJson(res, 400, { error: `${branch} has no upstream to pull from` });
      // Sync is pull then push, the order VS Code uses: the push only goes out
      // once the branch holds everything the remote already has.
      if (pulled) {
        if (pulled.code !== 0) return sendJson(res, 400, { error: gitError(pulled) });
        if (body.op === 'pull') return sendJson(res, 200, { ok: true });
        if (ahead.code === 0 && ahead.out.trim() === '0') return sendJson(res, 200, { ok: true });
      }
      const r = await push();
      return r.code === 0 ? sendJson(res, 200, { ok: true }) : sendJson(res, 400, { error: gitError(r) });
    }
    default:
      return sendJson(res, 400, { error: `unknown op: ${String(body.op)}` });
  }
}

// --- terminals (ws + node-pty, multi-session) -------------------------------
// Sessions are server-owned and outlive their websockets: hiding a terminal,
// switching tabs or reloading the browser reattaches by id and replays the
// scrollback. Same model as the VS Code integrated terminal.
//
// Control plane (HTTP):
//   GET    /api/terminals       → {terminals:[{id,title,pid,cwdLabel}]}
//   POST   /api/terminals       → {id,...}   spawn a new shell
//   DELETE /api/terminals?id=x  → {ok:true}  kill the process
// Data plane (WS): /api/pty?id=<id>, JSON envelopes both ways:
//   client → server: {t:'d', d:string} stdin, {t:'r', cols, rows} resize
//   server → client: {t:'d', d:string} output, {t:'x', code, signal} shell exited,
//                    {t:'open', kind, path, reuse} — `code-gh` asking the tab
//                    that owns this shell to open something

// POST /api/open {path, reuse, term} — the endpoint `code-gh` posts to.
// Resolves the path inside the served root, decides file vs folder, then
// pushes the request down the sockets of the terminal that asked, so the open
// lands in the browser tab the command was actually typed in.
async function apiOpen(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const rel = typeof body.path === 'string' && body.path ? body.path : '.';
  const abs = resolveSafe(rel);
  if (!abs) return sendJson(res, 400, { error: `path is outside the served root: ${rel}` });
  let st;
  try {
    st = await fs.stat(abs);
  } catch {
    return sendJson(res, 404, { error: `no such file or directory: ${rel}` });
  }
  const term = String(body.term ?? '');
  const sockets = isTmuxId(term) ? tmuxChats.socketsOf(term) : sessions.get(term)?.sockets;
  if (!sockets) return sendJson(res, 404, { error: 'unknown terminal session' });
  const kind = st.isDirectory() ? 'folder' : 'file';
  const clientPath = toClientPath(abs);
  const frame = JSON.stringify({ t: 'open', kind, path: clientPath, reuse: !!body.reuse });
  let delivered = 0;
  for (const ws of sockets) {
    if (ws.readyState === ws.OPEN) {
      ws.send(frame);
      delivered += 1;
    }
  }
  if (!delivered) return sendJson(res, 409, { error: 'this terminal has no browser tab attached' });
  return sendJson(res, 200, { ok: true, kind, path: clientPath });
}

// GET /api/term-paths?term=<id>&path=<p>&path=<p> -> {found: {<p>: clientPath}}
// Which of these paths, as printed in a terminal, name a file: the lookup
// behind Cmd/Ctrl-click file links. A relative path resolves against the
// shell's current directory (read live from /proc where there is one, else
// the directory it started in), ~ against the server user's home. The reach
// is the same as /api/file, which already opens absolute paths anywhere.
async function apiTermPaths(res, params) {
  const term = params.get('term') ?? '';
  const s = isTmuxId(term) ? await tmuxChats.find(term) : sessions.get(term);
  let cwd = s?.cwd ?? ROOT;
  if (s?.pid) cwd = await fs.readlink(`/proc/${s.pid}/cwd`).catch(() => cwd);
  const home = os.homedir();
  const found = {};
  const above = await foldersUpToRepo(cwd);
  for (const raw of params.getAll('path').slice(0, 64)) {
    if (!raw) continue;
    let p = raw;
    if (home && (p === '~' || p.startsWith('~/'))) p = path.join(home, p.slice(1));
    // `./x` and `../x` say which folder they mean; any other relative path may
    // be written from the repository, or from a project folder inside it.
    const bases = path.isAbsolute(p) || /^\.{1,2}\//.test(p) ? [cwd] : [cwd, ...above];
    for (const base of bases) {
      const abs = path.resolve(base, p);
      const st = await fs.stat(abs).catch(() => null);
      if (st?.isFile()) { found[raw] = toClientPath(abs); break; }
    }
  }
  sendJson(res, 200, { found });
}

// The parents of `dir` up to the top of its git repository, nearest first;
// none when it is not in one, so a search never wanders over the whole disk.
async function foldersUpToRepo(dir) {
  const out = [];
  for (let d = dir; ; d = path.dirname(d)) {
    if (d !== dir) out.push(d);
    if (await fs.stat(path.join(d, '.git')).catch(() => null)) return out;
    if (path.dirname(d) === d) return [];
  }
}

const inRoot = (abs) => abs === ROOT || abs.startsWith(ROOT + path.sep);

// One shape for both kinds of chat: a tmux session, or a direct child of this
// server where tmux is missing.
function chatInfo(c) {
  const abs = c.cwd ?? ROOT;
  const home = os.homedir();
  const exercise = c.exercise || exerciseDirOf(abs);
  const views = c.sockets?.size;
  return {
    ...sessionInfo({ ...c, ns: 'chat', title: c.title ?? c.name }),
    name: c.name ?? c.title,
    mode: isTmuxId(c.id) ? 'tmux' : 'direct',
    created: c.created,
    origin: c.origin,
    cwdLabel: abs === home || abs.startsWith(home + path.sep) ? `~${abs.slice(home.length)}` : abs,
    inWorkspace: inRoot(abs),
    exercise: exercise ? { path: toClientPath(exercise), name: path.basename(exercise), topic: path.basename(path.dirname(exercise)) } : null,
    state: c.state ?? 'running',
    ended: c.ended ?? null,
    viewers: c.viewers ?? views,
    ours: c.ours ?? views,
    panes: c.panes ?? 1,
  };
}

const directChats = () => [...sessions.values()].filter((s) => s.ns === 'chat');

// Answers 403 itself and returns null while chats are switched off.
async function chatSettings(res) {
  const settings = await effectiveSettings();
  if (settings['chat.enabled']) return settings;
  sendJson(res, 403, { error: offReason(settings, 'chat.enabled') });
  return null;
}

function sendChatError(res, e) {
  if (e instanceof ChatError) return sendJson(res, e.status, { error: e.message, ...e.extra });
  return sendJson(res, 500, { error: `the chat failed: ${String(e?.message ?? e)}` });
}

// GET /api/terminals?ns=chat -> {tmux, hidden, terminals: [Chat]}
async function apiChatList(res) {
  if (!(await chatSettings(res))) return;
  const { tmux, hidden, chats } = await tmuxChats.list();
  sendJson(res, 200, { tmux, hidden, terminals: [...chats, ...directChats()].map(chatInfo) });
}

// The folder a chat was asked to start in. Unlike a plain terminal's it may lie
// outside the served root, as the folder picker returns it. It is never created.
async function chatFolder(asked) {
  const typed = asked === '~' || asked.startsWith('~/') ? path.join(os.homedir(), asked.slice(1)) : asked;
  const abs = path.isAbsolute(typed) ? path.resolve(typed) : resolveSafe(typed);
  const isFolder = abs && (await fs.stat(abs).catch(() => null))?.isDirectory();
  if (!isFolder) throw new ChatError(400, `no such folder: ${asked}`, { field: 'folder' });
  return abs;
}

// POST /api/terminals?ns=chat&cwd=&name=&origin=&resume= -> Chat + {attached}
async function apiChatCreate(res, params) {
  const settings = await chatSettings(res);
  if (!settings) return;
  const resume = params.get('resume') ?? '';
  if (resume && !/^[A-Za-z0-9_-]+$/.test(resume)) return sendJson(res, 400, { error: 'bad session id' });
  const alreadyDirect = () => (resume ? directChats().find((s) => s.resume === resume) : null);
  try {
    const named = params.get('cwd') ? resolveSafe(params.get('cwd')) : null;
    let refused = named ? await moveRefusal(named) : null;
    if (refused) return sendRefusal(res, refused);
    let cwd = params.get('cwd') ? await chatFolder(params.get('cwd')) : null;
    const ownerFolder = resume ? await exercises.folderOfSession(resume) : null;
    cwd ??= ownerFolder ?? ROOT;
    refused = await moveRefusal(cwd);
    if (refused) return sendRefusal(res, refused);
    // The client only names a folder; whether it is an exercise is decided here.
    const pair = settings['chat.pairProgramming'] === true && settings['exercises.enabled']
      ? await exercises.exerciseForChat(cwd) : null;
    if (pair) cwd = pair.cwd;
    const exercise = exerciseDirOf(await fs.realpath(cwd).catch(() => cwd));
    const plainCommand = resume ? String(settings['chat.resumeCommand']).replaceAll('{sessionId}', resume) : String(settings['chat.command']);
    const { command, env: verdictEnv } = await chatVerdict(plainCommand, cwd, resume);
    const env = { ...verdictEnv, ...(pair ? { PAIR_PROGRAMMING_WATCH: pair.real } : {}) };
    const asked = params.get('origin');
    const origin = ['grading', 'panel'].includes(asked) ? asked : ownerFolder ? 'grading' : 'panel';
    const typedName = params.get('name') ?? '';

    if (alreadyDirect()) return sendJson(res, 200, { ...chatInfo(alreadyDirect()), attached: true });
    const made = await tmuxChats.create({ typedName, baseName: path.basename(exercise ?? cwd), resume, cwd, command, origin, exercise, env });
    if (made) return sendJson(res, 200, { ...chatInfo(made.chat), attached: made.attached });

    // No tmux: the chat is a child of this server and ends with it. Asked
    // again, because the same resume may have arrived twice meanwhile.
    if (alreadyDirect()) return sendJson(res, 200, { ...chatInfo(alreadyDirect()), attached: true });
    const title = typedName || params.get('label') || (resume ? `chat ${resume.slice(0, 8)}` : 'chat');
    const direct = createSession(cwd, { ns: 'chat', command, title, resume, origin, env: { ...effectTarget(), ...env } });
    broadcastEvent({ t: 'chats' });
    return sendJson(res, 200, { ...chatInfo(direct), attached: false });
  } catch (e) {
    return sendChatError(res, e);
  }
}

// DELETE /api/terminals?id=&created=&conversation=delete -> {ok, deleted?, kept?}
// `conversation=delete` is only honoured for a chat that continues a grading;
// a page from before it existed promised to keep the file, so it must ask.
async function apiChatStop(res, params) {
  if (!(await chatSettings(res))) return;
  const id = params.get('id');
  const created = params.get('created');
  try {
    if (params.get('conversation') === 'delete') {
      const chat = isTmuxId(id) ? await tmuxChats.find(id) : directChats().find((s) => s.id === id);
      if (!chat) throw new ChatError(404, 'no such chat');
      if (created && Number(created) !== chat.created) throw new ChatError(409, 'another session has this name now', { code: 'changed' });
      if (chat.origin !== 'grading') throw new ChatError(400, 'only a chat from a grading is deleted with its conversation');
      return sendJson(res, 200, { ok: true, ...await exercises.stopGradingChat(chat) });
    }
    await tmuxChats.kill(id, created);
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendChatError(res, e);
  }
}

const copyingPrompt = new Set(); // ids

// POST /api/terminals/prompt?id=<chat terminal> -> {text, lines, closed}
// What the user has typed into the chat's prompt, see prompt-copy.mjs.
async function apiPromptCopy(res, params) {
  if (!(await chatSettings(res))) return;
  const id = params.get('id') ?? '';
  if (copyingPrompt.has(id)) return sendJson(res, 409, { error: 'the prompt is already being copied' });
  copyingPrompt.add(id);
  try {
    const s = isTmuxId(id) ? await tmuxChats.promptSession(id) : directChats().find((x) => x.id === id);
    if (!s) return sendJson(res, 404, { error: 'no such chat' });
    return sendJson(res, 200, await copyPrompt(s));
  } catch (e) {
    return sendJson(res, 502, { error: String(e?.message ?? e) });
  } finally {
    copyingPrompt.delete(id);
  }
}

const wss = new WebSocketServer({ noServer: true });

// Per-session replay buffer. Enough to repaint a full screen plus history
// after a reattach, small enough that N idle sessions stay cheap.
const SCROLLBACK = 200_000;

// Terminal modes a program switches on once, at start, and that the replay
// must carry even after the 200k window has scrolled past the sequence that
// set them. A full-screen chat that had left `\e[?1049h` behind replayed into
// the normal buffer: the scroll buttons took the scrollback branch, found
// none, and did nothing, and wheel and arrow keys reached it wrong too.
// 1049/1047/47 alternate screen; 1 application cursor keys; 1000/1002/1003
// mouse reporting with 1006/1015 encodings; 1004 focus events; 2004 paste.
const STICKY_MODES = ['1049', '1047', '47', '1', '1000', '1002', '1003', '1004', '1006', '1015', '2004'];
const MODE_SEQ = /\x1b\[\?([\d;]+)([hl])/g;

// Fold the private-mode switches in `text` into `modes` (number → 'h' | 'l').
function foldModes(modes, text) {
  for (const m of text.matchAll(MODE_SEQ)) {
    for (const n of m[1].split(';')) if (STICKY_MODES.includes(n)) modes[n] = m[2];
  }
}

// What a fresh terminal must receive before the replay so it starts in the
// modes the dropped output had left it in. Alternate screen goes first so the
// rest lands on the screen the replay paints.
function modePrefix(modes) {
  return STICKY_MODES.filter((n) => modes[n] === 'h').map((n) => `\x1b[?${n}h`).join('');
}

const sessions = new Map();
let termSeq = 0;
// Ids carry a per-process prefix so a restarted server never hands out an id
// an open browser tab still holds for a dead shell: a reused `t1` made the
// new terminal collide with the old tab of the same name.
const termBoot = crypto.randomBytes(3).toString('hex');

// What a program in a terminal of ours finds on top of its own environment.
function terminalEnv(id) {
  return {
    TERM: 'xterm-256color',
    // Prepended rather than appended so the shim wins, but a user who ships
    // their own `code-gh` earlier in PATH still gets theirs.
    PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH ?? ''}`,
    GMD_TERM_ID: id,
    GMD_PORT: String(port),
    // The shim curls the API back, so it needs a dialable address. A
    // wildcard bind is not one and collapses to loopback; any other bind
    // (a tailnet address, say) is exactly what has to be dialed, because
    // loopback may not be listening at all.
    GMD_HOST: host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host,
    // A login shell inherits the parent's locale, and a daemon started
    // outside any session often has none — which is what makes vim draw
    // its box drawing as `~` and mangle multibyte input.
    LANG: process.env.LANG || process.env.LC_ALL || 'en_US.UTF-8',
    // Everything a shell can inherit is inherited right here. On macOS the
    // security session is the exception: it is kernel state, not an env var,
    // so a server started outside the graphical login hands every terminal a
    // sessionless pty with no login keychain, and git silently starts asking
    // for passwords. See
    // docs/traps/GIT_ASKS_FOR_A_PASSWORD_IN_THE_TERMINAL_BUT_NOT_IN_TERMINAL_APP.md
    COLORTERM: process.env.COLORTERM || 'truecolor',
    // xterm.js renders OSC 8 hyperlinks, but nothing in a bare xterm-256color
    // environment says so, and CLIs that ask (Claude Code among them) fall
    // back to printing a markdown link as `label (url)`, the whole address
    // spelled out over several rows. With this they print just the label as
    // a link, which the terminal's linkHandler opens like any other link.
    // A value the user set themselves, `0` included, is kept.
    FORCE_HYPERLINK: process.env.FORCE_HYPERLINK ?? '1',
  };
}

function createSession(cwd, opts = {}) {
  if (!pty) throw new Error(`terminal unavailable — node-pty is not installed (${ptyError})`);
  const shell = process.env.SHELL || '/bin/bash';
  // Assigned before the spawn, not after, because the shell needs it in its
  // environment: `code-gh` posts the id back, and that is how the server knows
  // which browser tab asked for the open.
  const id = `t${termBoot}-${++termSeq}`;
  // Login shell so the user's rc/profile chain loads — same feel as the
  // VS Code integrated terminal.
  // A chat session runs its command in a login shell and ends with it.
  const p = pty.spawn(shell, opts.command ? ['-lc', opts.command] : ['-l'], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: cwd ?? ROOT,
    env: {
      ...process.env,
      ...terminalEnv(id),
      ...(auth ? { GMD_TOKEN: auth } : {}),
      ...opts.env,
    },
  });
  const s = {
    id,
    // "Open new terminal here" labels the tab with the folder it starts in.
    title: opts.title ? opts.title : cwd && cwd !== ROOT ? `${path.basename(shell)} — ${path.basename(cwd)}` : path.basename(shell),
    cwd: cwd ?? ROOT,
    pty: p,
    pid: p.pid,
    buf: '',
    // Modes as of the first character of `buf`, i.e. set by output since dropped.
    headModes: {},
    sockets: new Set(),
    ns: opts.ns ?? '',
    resume: opts.resume || null,
    created: Math.floor(Date.now() / 1000),
    origin: opts.origin ?? null,
    workspace: opts.workspace,
  };
  p.onData((d) => {
    const all = s.buf + d;
    if (all.length > SCROLLBACK) {
      // A sequence cut in half at the boundary is lost either way; scanning
      // with a short overlap catches one that straddles it.
      const cut = all.length - SCROLLBACK;
      foldModes(s.headModes, all.slice(0, cut + 16).replace(/\x1b\[\?[\d;]*$/, ''));
    }
    s.buf = all.slice(-SCROLLBACK);
    const frame = JSON.stringify({ t: 'd', d });
    for (const ws of s.sockets) if (ws.readyState === ws.OPEN) ws.send(frame);
  });
  p.onExit(({ exitCode, signal }) => {
    // Shell exited (or was killed) → the session is gone, exactly like a VS
    // Code terminal tab closing itself. Attached clients drop the tab.
    sessions.delete(s.id);
    // The signal rides along because without it a killed shell is
    // indistinguishable from `exit 0` on the wire: node-pty reports exitCode 0
    // for a SIGKILL, and the client decides whether to close the tab or keep
    // it around with the reason on screen.
    const frame = JSON.stringify({ t: 'x', code: exitCode ?? 0, signal: signal ?? 0 });
    for (const ws of s.sockets) {
      if (ws.readyState === ws.OPEN) {
        ws.send(frame);
        ws.close();
      }
    }
    s.sockets.clear();
    if (s.ns === 'chat') broadcastEvent({ t: 'chats' });
  });
  sessions.set(s.id, s);
  return s;
}

function sessionInfo(s) {
  // The working directory is what lets a client group sessions by workspace.
  // Reported the same way the `folder` query parameter is written — relative
  // to the served root, or absolute when the shell sits outside it.
  const abs = s.cwd ?? ROOT;
  const rel = abs === ROOT ? '' : path.relative(ROOT, abs);
  return { id: s.id, title: s.title, pid: s.pid, cwd: rel.startsWith('..') ? abs : rel, ns: s.ns, resume: s.resume, workspace: s.workspace };
}

// Kill the shell AND everything it started. Two passes, because one is not
// enough: node-pty's child is a session leader (pid === pgid === sid), so the
// negative-pid signal reaches the shell plus its foreground job — but under
// job control every background job gets its own process group, so those need
// the session-wide sweep to avoid becoming strays.
// `wait` is for shutdown, where nothing async would get to run.
function signalTree(s, name, wait = true) {
  try { process.kill(-s.pid, `SIG${name}`); } catch {}
  try { s.pty.kill(`SIG${name}`); } catch {}
  const sweep = [`-${name}`, '-s', String(s.pid)];
  try {
    if (wait) spawnSync('pkill', sweep, { timeout: 2000 });
    else spawn('pkill', sweep, { stdio: 'ignore', timeout: 2000 }).on('error', () => {});
  } catch {}
}

// Hang up first, as a closing terminal window does, and force only what is
// still there after the grace. Claude Code notes each fullscreen start and
// clears the note about 10 s later or on a clean exit. A chat SIGKILLed before
// that counts as a failed start, and two of those make every later chat on the
// host use the classic renderer, which takes no mouse. It needs about 0.8 s.
// Stays under the 2 s stopChats (exercises.mjs) waits for a chat to be gone.
const HANGUP_GRACE_MS = 1500;
const ending = new Set(); // hung up on, not yet force-killed

function killSession(id) {
  const s = sessions.get(id);
  if (!s) return false;
  sessions.delete(id);
  ending.add(s);
  signalTree(s, 'HUP', false);
  setTimeout(() => {
    signalTree(s, 'KILL', false);
    ending.delete(s);
  }, HANGUP_GRACE_MS);
  return true;
}

// Never outlive the server. Signal handlers cover Ctrl-C, systemd stop and a
// closed launching terminal; the exit hook covers clean exits and uncaught
// throws. A SIGKILL of this process runs none of them — there the kernel's
// SIGHUP-on-pty-master-close is the only backstop, which is exactly why the
// group + session sweep above matters everywhere else.
let shuttingDown = false;

function killAllSessions() {
  tmuxChats.closeViews();
  for (const s of [...sessions.values(), ...ending]) signalTree(s, 'KILL');
  sessions.clear();
}

const treeAlive = (s) => sessions.has(s.id) || spawnSync('pgrep', ['-s', String(s.pid)], { timeout: 2000 }).status === 0;

async function hangUpAllSessions() {
  tmuxChats.closeViews();
  const all = [...sessions.values(), ...ending];
  for (const s of all) signalTree(s, 'HUP');
  const deadline = Date.now() + HANGUP_GRACE_MS;
  while (Date.now() < deadline && all.some(treeAlive)) await new Promise((r) => setTimeout(r, 50));
  // The exit hook drops exited shells from its list, so sweep them all here.
  for (const s of all) signalTree(s, 'KILL');
}

process.on('exit', killAllSessions);
// Keep `list-servers` honest on a clean exit. A hard kill skips this and
// leaves the file behind; the pid liveness check reaps it on the next read.
process.on('exit', () => unregisterServer(port));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
  process.on(sig, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await hangUpAllSessions();
    process.exit(sig === 'SIGINT' ? 130 : 0);
  });
}
process.on('uncaughtException', (e) => {
  console.error(e);
  killAllSessions();
  process.exit(1);
});

// Attach a socket to an existing session. The socket is a *view* onto the
// pty — closing it (tab switch, reload) never kills the shell; only an
// explicit DELETE or the shell exiting does.
wss.on('connection', (ws, req) => {
  // A malformed frame or a reset connection emits 'error'; unhandled, it
  // would take the whole process down. 'close' follows and cleans up.
  ws.on('error', () => {});
  const url = new URL(req.url, `http://${req.headers.host}`);
  const id = url.searchParams.get('id') ?? '';
  if (isTmuxId(id)) return tmuxChats.attach(ws, id);
  const s = sessions.get(id);
  if (!s) {
    ws.send(JSON.stringify({ t: 'x', code: 0 }));
    ws.close();
    return;
  }
  s.sockets.add(ws);
  // `replay` marks old output: the page must not act on it again (a clipboard
  // request in it was answered when it was new).
  if (s.buf) ws.send(JSON.stringify({ t: 'd', d: modePrefix(s.headModes) + s.buf, replay: true }));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.t === 'd' && typeof msg.d === 'string') s.pty.write(msg.d);
    else if (msg.t === 'scroll' && s.ns === 'chat' && Object.hasOwn(SCROLL_KEYS, msg.to)) s.pty.write(SCROLL_KEYS[msg.to]);
    else if (msg.t === 'r' && Number.isInteger(msg.cols) && Number.isInteger(msg.rows)) {
      try { s.pty.resize(Math.max(2, msg.cols), Math.max(1, msg.rows)); } catch {}
    }
  });
  ws.on('close', () => {
    s.sockets.delete(ws);
  });
});

// --- exercises, grading, chat and effects (all opt-in) -----------------------
// Off unless the user turns them on in settings.json. The IDE stays neutral
// about which AI harness grades or chats: the commands are settings, and
// Claude Code only appears as their default values.
//
//   GET   /api/teach/settings              → effective settings (defaults merged)
//   PATCH /api/teach/settings {key: value} → set keys in the user settings file
// The user settings file is the same one the Settings tab edits, and it may
// hold comments, so it is read as JSONC and written one key at a time.
//   POST  /api/effect {kind}         → 'confetti' ('win') | 'shake' ('retry') to every browser
//   GET   /api/exercises…, /api/chats  → see exercises.mjs
//   POST  /api/exercises/complete {path}  → append a manual-complete line
//   POST  /api/exercises/reopen {path}    → take that back
//   POST  /api/exercises/grade {path}     → NDJSON stream: {t:'line'} … {t:'done'}
//   WS    /api/events                → server pushes {t:'effect'}, {t:'exercises'}

const SETTINGS_DEFAULTS = {
  'chat.enabled': false,
  'chat.command': 'claude',
  'chat.resumeCommand': 'claude --resume {sessionId}',
  'chat.pairProgramming': false,
  'exercises.enabled': false,
  'exercises.home': '~/dev/exercises',
  // Absolute or ~/ folders whose exercises are left out of every list and of sync.
  'exercises.ignoredFolders': [],
  'exercises.graderCommand': ['claude', '-p', '{prompt}', '--model', '{model}', '--setting-sources', 'project', '--output-format', 'stream-json', '--verbose', '--allowedTools', 'Bash Read'],
  'exercises.model': 'claude-sonnet-5-5',
  'exercises.graderPrompt': '',
  // exercises | all | off. Building an environment can run a package's build
  // code, so this is read from the user file only, never from a workspace.
  'python.scriptEnvironments': 'exercises',
  // Fleet progress sync, see server/progress-sync.mjs. User file only: the
  // password is a secret and the endpoint is where progress is sent.
  'sync.enabled': false,
  'sync.endpoint': '',
  'sync.username': '',
  'sync.password': '',
  'sync.host': '',
  'sync.openUrl': '',
  // Search by meaning, see server/learner-search.mjs. Live once the endpoint is
  // filled in; `enabled` is only an off switch. User file only: the key is a secret.
  'learnerSearch.enabled': true,
  'learnerSearch.endpoint': '',
  'learnerSearch.model': 'gemini-embedding-2',
  'learnerSearch.apiKey': '',
  // null: the model's own cut-off and vector size.
  'learnerSearch.minScore': null,
  'learnerSearch.dimensions': null,
  // Also search the other synced hosts by meaning: sends this host's exercise
  // vectors, never their text, to the sync service.
  'learnerSearch.otherHosts': false,
};

const DEFAULT_GRADER_PROMPT = `You are grading a small coding exercise. The current directory is the exercise folder.
1. Read .grade/task.md: it states the challenge and how to run the exercise.
2. If .grade/check.py exists, run it (python3 .grade/check.py). Exit 0 means the facts pass. Treat it as evidence; you may overrule it if you give a reason.
3. Read the student's file and run it as task.md says. It is the one "entry" names in .grade/lesson.json, else ex.*. A comment at its top with one of these headings alone on a line is the exercise's instructions, not the student's work: ${HEADINGS.join(', ')}. Any other comment is the student's code.
4. Grade against the intent of the task, not exact wording. .grade/solution.* is a reference only.
Be kind and brief. On a pass, congratulate and add one short tailored tip. On a miss, say "Almost there" and give exactly one hint, never the full answer, never the word "wrong".
Do not edit any file.
Your final line must be a single JSON object and nothing else:
{"verdict":"pass","message":"<one or two sentences for the student>"}
or
{"verdict":"retry","message":"<one or two sentences with one hint>"}`;

function settingsFile() {
  return path.join(LSP_CONFIG_HOME, 'settings.json');
}

// The user's settings.json as it is, without the defaults.
const readUserSettings = () => readSettingsFile(settingsFile(), toClientPath(settingsFile()));

async function effectiveSettings() {
  const settings = { ...SETTINGS_DEFAULTS, ...(await readUserSettings()) };
  // A practice space never syncs or calls a search service, whatever its file says.
  if (IS_DEMO) for (const key of Object.keys(settings)) if (/^(sync|learnerSearch)\./.test(key)) settings[key] = SETTINGS_DEFAULTS[key];
  return settings;
}

// Why a teaching feature is off, for the refusal message.
function offReason(settings, key) {
  return settings._error ? `${key} is off because ${settings._error}` : `${key} is off: set it to true in ${toClientPath(settingsFile())}`;
}

// Open pages re-read the teaching settings whenever the user file changes,
// whoever wrote it: the IDE editor, the Settings tab or a shell. The folder
// is watched, not the file, because a save replaces the file by rename.
let settingsWatchTimer = null;
function watchUserSettings() {
  try {
    fsWatch(LSP_CONFIG_HOME, (_ev, name) => {
      if (name && name !== 'settings.json') return;
      clearTimeout(settingsWatchTimer);
      settingsWatchTimer = setTimeout(() => broadcastEvent({ t: 'settings' }), 150);
    }).on('error', () => {});
  } catch {
    // No config folder yet: the first Settings tab write creates it and
    // broadcasts on its own.
  }
}

const HOME_KEY = 'exercises.home'; // checked on every save, for this user only

async function apiSettingsPatch(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'expected an object' });
  for (const k of Object.keys(body)) {
    if (!SETTING_KEY_RE.test(k) || UNSAFE_KEYS.has(k)) return sendJson(res, 400, { error: `not a settings key: ${k}` });
  }
  if (Object.hasOwn(body, HOME_KEY)) {
    const { error } = checkHome(body[HOME_KEY], { ...(await effectiveSettings()), ...body });
    if (error) return sendJson(res, 400, { error });
  }
  try {
    await searchKey.saving(await effectiveSettings(), body);
    await patchUserSettings(body);
    if ('learnerSearch.otherHosts' in body) progressSync.changed(); // sends or removes the vectors now
  } catch (e) { return sendJson(res, 500, { error: String(e?.message ?? e) }); }
  broadcastEvent({ t: 'settings' });
  return sendJson(res, 200, redactSettings(await effectiveSettings()));
}

// Writes keys into the user's settings.json and keeps the rest of the file,
// comments and layout included. null removes a key, so a setting can go back
// to its default. Writes to one file run one after another.
async function patchUserSettings(body) {
  const file = settingsFile();
  const prev = settingsChains.get(file) ?? Promise.resolve();
  const write = prev.catch(() => {}).then(async () => {
    let text = '';
    try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let out = text;
    for (const [k, v] of Object.entries(body)) out = jsoncSetKey(out, k, v);
    if (out === text) return;
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, out, { mode: 0o600 });
    await commitTemp(tmp, file);
  });
  settingsChains.set(file, write);
  write.finally(() => { if (settingsChains.get(file) === write) settingsChains.delete(file); }).catch(() => {});
  await write;
}

// One socket per browser tab, whatever workspace it shows. Effects are meant
// to be seen by everyone watching, so they go to all of them.
const eventsWss = new WebSocketServer({ noServer: true });
const eventSockets = new Set();
eventsWss.on('connection', (ws) => {
  ws.on('error', () => {});
  eventSockets.add(ws);
  pomodoro.pageConnected();
  live.connect(ws);
  ws.on('close', () => eventSockets.delete(ws));
});

const answerHash = async (handler) => {
  const { status, body } = await answerOf(handler);
  return `${status}:${hashOf(body)}`;
};

// What a folder's listing depends on: its own entries, and the ignore rules and
// git index above it. A few stat calls, so the listing itself (which runs git)
// is made only when one of them moved. A change they cannot show, such as a
// link's target or a global ignore file, is found by the listing every 30 s.
const FOLDER_RELIST_MS = 30_000;
async function folderStamp(abs) {
  const files = [abs];
  for (let dir = abs; dir === ROOT || dir.startsWith(ROOT + path.sep); dir = path.dirname(dir)) {
    files.push(path.join(dir, '.gitignore'), path.join(dir, '.git', 'index'), path.join(dir, '.git', 'info', 'exclude'));
    if (dir === path.dirname(dir)) break;
  }
  const stats = await Promise.all(files.map((f) => fs.stat(f).catch(() => null)));
  return stats.map((s) => (s ? `${s.mtimeMs}/${s.ctimeMs}` : '-')).join(' ');
}

// What a language server list shows, without its memory and its running log,
// which move all the time. Reads no process table. The rest of the answer
// (settings, tools on PATH) costs more, so it is made only when a server moved,
// and every 10 s for a change made outside.
const LSP_RELIST_MS = 10_000;
async function lspListStamp(ws, topic) {
  const moves = JSON.stringify([[...lspServers.values()].map((s) => [s.id, s.state, lspStatus(s), [...s.progress.values()].pop(), s.script?.state, s.script?.error]), [...lspScriptStopped]]);
  if (moves === topic.moves && Date.now() - topic.listedAt < LSP_RELIST_MS) return topic.list;
  const { body } = await answerOf((res) => apiLspList(res, new URLSearchParams(ws === null ? {} : { workspace: ws }), { memory: false }));
  const list = JSON.parse(body);
  topic.moving = (list.servers ?? []).some((s) => ['starting', 'indexing', 'stopping', 'waiting'].includes(s.status));
  for (const s of list.servers ?? []) { s.rssMB = null; if (s.state !== 'exited') s.stderrTail = null; }
  topic.moves = moves;
  topic.listedAt = Date.now();
  return (topic.list = hashOf(JSON.stringify(list)));
}
const lspEvery = (topic) => (topic.moving ? 1000 : 3000);

// The panel shows memory too. It counts as changed once it moved by 2 % and
// 2 MB, so a server at rest does not make the page ask again.
async function lspMemoryStamp(topic) {
  if (Date.now() - (topic.memoryAt ?? 0) < 3000) return topic.memoryTurn;
  const running = [...lspServers.values()].filter((s) => s.pid && !['exited', 'stopping'].includes(s.state));
  const rss = running.length ? await lspRssTree(running.map((s) => s.pid)) : new Map();
  topic.memoryAt = Date.now();
  topic.memoryTurn ??= 0;
  const told = topic.memory ?? new Map();
  const moved = running.some((s) => {
    const now = rss.get(s.pid) ?? 0;
    const before = told.get(s.pid) ?? 0;
    return Math.abs(now - before) > Math.max(2048, before * 0.02);
  });
  if (moved) { topic.memory = rss; topic.memoryTurn++; }
  return topic.memoryTurn;
}

// What pages show, checked here once for all of them. See live-watch.mjs.
const live = createLiveWatch({
  kinds: {
    file: {
      every: 2000,
      async check(rest) {
        const abs = resolveSafe(rest);
        const s = abs && await fs.stat(abs).catch(() => null);
        if (s) return String(s.mtimeMs);
        // An exercise's new place can be recorded some time after its file has
        // gone, so the record is part of the answer: pages look again then.
        if (!abs || !exerciseDirOf(abs)) return 'gone';
        const real = await realOf(abs);
        const moves = await loadMoves(LSP_CONFIG_HOME);
        return isMoving(real, moves) ? 'gone, moving' : `gone:${findMoved(real, moves) ?? ''}`;
      },
    },
    // "<folder>\n<workspace>": the workspace decides which rows are dimmed.
    folder: {
      every: 2000,
      async check(rest, topic) {
        const [folder, ws = ''] = rest.split('\n');
        const abs = resolveSafe(folder || '.');
        if (!abs) return 'outside';
        const stamp = await folderStamp(abs);
        if (topic.sig !== null && stamp === topic.stamp && Date.now() - topic.listedAt < FOLDER_RELIST_MS) return topic.sig;
        const sig = await answerHash((res) => apiTree(res, new URLSearchParams({ path: folder, ws })));
        topic.stamp = stamp;
        topic.listedAt = Date.now();
        return sig;
      },
    },
    git: { every: 3000, check: (repo) => answerHash((res) => apiGitStatus(res, new URLSearchParams({ repo }))) },
    // Workspace -> its engine's state. Followed only while an engine runs.
    dbt: { every: 2000, check: (ws) => answerHash((res) => dbtManagerFor(ws).handle({ method: 'GET' }, res, new URL('http://x/api/dbt/status'), { sendJson })) },
    // The practice space's guide: its first step is passed by a line in a file.
    guide: { every: 1500, check: () => hashOf(JSON.stringify(DEMO?.walkthrough() ?? null)) },
    // One workspace's servers (status bar), and everyone's with memory (panel).
    lsp: { every: lspEvery, check: lspListStamp },
    'lsp-all': { every: lspEvery, check: async (_, topic) => `${await lspListStamp(null, topic)}/${await lspMemoryStamp(topic)}` },
    // The list of running chats, not what they print: that has a socket of its own.
    chats: { every: 5000, check: () => answerHash((res) => apiChatList(res)) },
  },
});

function broadcastEvent(msg) {
  const frame = JSON.stringify(msg);
  let n = 0;
  for (const ws of eventSockets) {
    if (ws.readyState === ws.OPEN) {
      ws.send(frame);
      n += 1;
    }
  }
  return n;
}

// Where a hook in a chat reports a graded answer: it posts {kind: 'win'|'retry'}
// to $CC_WEB_URL/api/effect. Chats only: a tmux server started in a plain
// terminal would hand the variable to everything started in it later. A hook has
// no token to send, so with --auth it keeps its own default.
function effectTarget() {
  if (auth || process.env.CC_WEB_URL) return {};
  const to = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  return { CC_WEB_URL: `http://${to.includes(':') ? `[${to}]` : to}:${port}` };
}

const EFFECT_KINDS = { confetti: 'confetti', shake: 'shake', win: 'confetti', retry: 'shake' };

// The effect a verdict from a chat just showed. The hook of that chat reports the
// same answer when its turn ends, and one answer gets one burst.
const CHAT_REPEAT_MS = 60_000;
let chatEffect = null;

async function apiEffect(req, res) {
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' });
  }
  const kind = Object.hasOwn(EFFECT_KINDS, body?.kind) ? EFFECT_KINDS[body.kind] : null;
  if (!kind) return sendJson(res, 400, { error: "kind must be 'confetti' or 'shake'" });
  const shown = chatEffect?.kind === kind && Date.now() - chatEffect.at < CHAT_REPEAT_MS;
  if (shown) chatEffect = null;
  return sendJson(res, 200, { ok: true, delivered: shown ? eventSockets.size : broadcastEvent({ t: 'effect', kind }) });
}

// --- exercise folders ---------------------------------------------------------
// <anywhere>/teaching-exercises/<topic>/<NN-slug>/ with ex.* and .grade/.

// Listing, records, chats and deletion live in exercises.mjs; grading is below.

// Chats run in tmux where there is one, so they outlive this server and other
// tools on the host can open them. See tmux-chats.mjs.
const chatTokenFile = () => path.join(LSP_CONFIG_HOME, `chat-token-${port}`);

// A tmux session starts with a cleaned environment; this is what a chat needs
// from this server. The token goes by file: tmux would show a value to anyone
// who can run `ps` or `tmux show-environment`.
function tmuxChatEnv(id) {
  const kept = ['CC_WEB_URL', 'CLAUDE_CONFIG_DIR'].filter((key) => process.env[key]);
  return {
    ...terminalEnv(id),
    ...Object.fromEntries(kept.map((key) => [key, process.env[key]])),
    ...effectTarget(),
    ...(auth ? { GMD_TOKEN_FILE: chatTokenFile() } : {}),
  };
}

// Written once the port is bound and the token is final.
function writeChatToken() {
  const file = chatTokenFile();
  try {
    if (!auth) return rmSync(file, { force: true });
    mkdirSync(path.dirname(file), { recursive: true });
    const draft = `${file}.${process.pid}.tmp`;
    rmSync(draft, { force: true });
    writeFileSync(draft, auth, { mode: 0o600 });
    renameSync(draft, file);
  } catch (e) {
    console.error(`could not write ${file}: ${e.message}`);
  }
}

// The program names that mark a tmux pane as a chat: the first word of each
// command that is not a variable assignment.
async function chatPrograms() {
  const settings = await effectiveSettings();
  return ['chat.command', 'chat.resumeCommand']
    .map((key) => String(settings[key]).trim().split(/\s+/).find((word) => !/^\w+=/.test(word)))
    .filter(Boolean)
    .map((word) => path.basename(word));
}

const tmuxChats = createTmuxChats({
  pty,
  chatEnv: tmuxChatEnv,
  programs: chatPrograms,
  serverPids: () => listServers().map((entry) => entry.pid),
  broadcast: broadcastEvent,
  graceMs: HANGUP_GRACE_MS,
});

const exercises = createExercises({
  root: ROOT,
  configHome: () => LSP_CONFIG_HOME,
  resolveSafe,
  toClientPath,
  sendJson,
  readBody,
  settings: effectiveSettings,
  offReason,
  broadcast: broadcastEvent,
  chatTerminals: () => [...directChats(), ...tmuxChats.cachedChats()],
  refreshChats: () => tmuxChats.refresh(),
  killTerminal: async (s) => (isTmuxId(s.id) ? tmuxChats.kill(s.id, s.created) : killSession(s.id)),
  openConversations: async () => new Set((await tmuxChats.refresh()).records.map((r) => r.sessionId)),
  standIns: () => progressSync.standIns,
});

// Secrets stay on this host: the page only learns whether each one is set.
function redactSettings(settings) {
  const { 'sync.password': password, 'learnerSearch.apiKey': apiKey, ...rest } = settings;
  return { ...rest, 'sync.passwordSet': !!password, 'learnerSearch.apiKeySet': !!apiKey };
}

const progressSync = createProgressSync({
  root: ROOT,
  configHome: () => LSP_CONFIG_HOME,
  exercises,
  settings: effectiveSettings,
  saveSettings: patchUserSettings,
  offReason,
  sendJson,
  readBody,
  version: VERSION,
  broadcastEvent,
  onFleet: (c, fleet) => void hostNudge.remember(c, fleet),
  onPushed: (c, about) => void learnerSearch.pushed(c, about),
});
const hostNudge = createHostNudge({ file: () => path.join(LSP_CONFIG_HOME, 'map', 'pomodoro-hosts.json'), service: progressSync.service });
const pomodoro = createPomodoroServer({
  configHome: () => LSP_CONFIG_HOME, settings: effectiveSettings, offReason, sendJson, readBody,
  service: progressSync.service, broadcastEvent, pages: () => eventSockets.size, hostNudge,
});
// This server's own GET answers, for the focus section of /api/learner/brief.
async function ownRoute(route) {
  const url = new URL(route, 'http://here');
  const part = url.pathname === '/api/focus' ? learnerSync : url.pathname.startsWith('/api/sync/') ? progressSync : exercises;
  const res = { writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
  if (!(await part.route({ method: 'GET', headers: {} }, res, url))) throw new Error(`${route} is not known`);
  if (res.code !== 200) throw Object.assign(new Error(res.body.error), { status: res.code });
  return res.body;
}
const openFocus = async () => ({ get: ownRoute, focus: await ownRoute('/api/focus'), root: ROOT, from: 'server', elsewhere: false, ...(await (await import('./focus-cli.mjs')).ownAddress()) });
const roadmaps = createRoadmaps({ originOf: (id) => progressSync.standIns.originOf(id), configHome: () => LSP_CONFIG_HOME, settings: effectiveSettings, offReason, sendJson, readBody, resolveSafe, snapshotItems: () => progressSync.snapshotItems(), loadItems: (id) => progressSync.loadItems(id), fleetEvidence: () => progressSync.fleetEvidence(), openFocus, changed: () => broadcastEvent({ t: 'map' }) });
const mapData = createMapData({ configHome: () => LSP_CONFIG_HOME, settings: effectiveSettings, offReason, sendJson, readBody, sync: () => learnerSync });
const learnerSync = createLearnerSync({ configHome: () => LSP_CONFIG_HOME, settings: effectiveSettings, offReason, sendJson, readBody, service: progressSync.service, broadcastEvent });
const activity = createActivity({ settings: effectiveSettings, offReason, sendJson, learnerStore: () => roadmaps.learnerStore(), snapshotItems: () => progressSync.snapshotItems() });
const searchKey = createKeyPin(() => path.join(LSP_CONFIG_HOME, 'learner-search-key.json'));
const learnerSearch = createLearnerSearch({ root: ROOT, cacheHome: () => CACHE_HOME, settings: effectiveSettings, offReason, sendJson, snapshotItems: () => progressSync.snapshotItems(), roadmapSource: () => roadmaps.roadmapSource(), fleetSource: () => progressSync.fleetSource(), syncService: progressSync.service, keyAllowed: searchKey.allowed, ownRoute });

async function readExerciseBody(req, res) {
  // Grading starts a program, so it must not answer while the feature is off,
  // nor to a form another web page can post without a preflight.
  const settings = await effectiveSettings();
  if (!settings['exercises.enabled']) {
    sendJson(res, 403, { error: offReason(settings, 'exercises.enabled') });
    return null;
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    sendJson(res, 415, { error: 'content-type must be application/json' });
    return null;
  }
  let body;
  try {
    body = JSON.parse(String(await readBody(req)) || '{}');
  } catch {
    sendJson(res, 400, { error: 'invalid JSON body' });
    return null;
  }
  req.json = body;
  const abs = typeof body?.path === 'string' ? resolveSafe(body.path) : null;
  const exAbs = abs ? exerciseDirOf(abs) : null;
  if (exAbs && !IS_DEMO && inDemoSpace(exAbs)) {
    sendJson(res, 403, { error: 'this exercise belongs to the practice space: run `gh-md-editor demo`' });
    return null;
  }
  if (!exAbs) {
    sendJson(res, 400, { error: 'not inside teaching-exercises/<topic>/<exercise>/' });
    return null;
  }
  const real = await realOf(exAbs);
  const moves = await loadMoves(LSP_CONFIG_HOME);
  const movedTo = existsSync(exAbs) ? null : findMoved(real, moves);
  if (isMoving(real, moves) || (movedTo && isMoving(movedTo, moves))) {
    sendRefusal(res, await moveRefusal(real) ?? await moveRefusal(movedTo));
    return null;
  }
  return movedTo ?? exAbs;
}

const MOVE_WAIT_MS = 10 * 60_000;

// Adds an attempt to an exercise that may have moved since the caller looked,
// and returns the folder it is in now. Waits for a running move, because a row
// written to a folder while it is copied is lost. `real` was its real path then.
async function recordAttempt(real, row) {
  const giveUp = Date.now() + MOVE_WAIT_MS;
  for (;;) {
    const moves = await loadMoves(LSP_CONFIG_HOME);
    // A program that kept the old path may have made an empty folder there again.
    const now = existsSync(path.join(real, '.grade')) ? real : findMoved(real, moves) ?? real;
    if (!isMoving(real, moves) && !isMoving(now, moves)) {
      if (!existsSync(now)) throw new Error('the exercise is gone');
      try {
        await exercises.append(now, row);
        return now;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (Date.now() > giveUp) throw new Error('the exercise is still being moved');
    await new Promise((done) => setTimeout(done, 300));
  }
}

async function apiExerciseComplete(req, res) {
  const exAbs = await readExerciseBody(req, res);
  if (!exAbs) return;
  if (!(await fs.stat(exAbs).catch(() => null))?.isDirectory()) return sendJson(res, 404, { error: 'the exercise is gone' });
  await recordAttempt(await realOf(exAbs), { event: 'manual-complete', verdict: 'pass', message: 'Marked complete by hand', session_id: null });
  broadcastEvent({ t: 'effect', kind: 'confetti', exercise: toClientPath(exAbs) });
  return sendJson(res, 200, { ok: true });
}

async function apiExerciseReopen(req, res) {
  const exAbs = await readExerciseBody(req, res);
  if (!exAbs) return;
  if (!(await fs.stat(exAbs).catch(() => null))?.isDirectory()) return sendJson(res, 404, { error: 'the exercise is gone' });
  await recordAttempt(await realOf(exAbs), { event: 'reopened', session_id: null });
  return sendJson(res, 200, { ok: true });
}

// Rewritten before each use too: a server run from a folder that is gone now may
// have pointed the launcher at it. A failure only costs the verdict command.
async function verdictLauncher() {
  const script = fileURLToPath(import.meta.url);
  return ensureLauncher({ cacheHome: path.resolve(CACHE_HOME), home: process.env.GH_MD_EDITOR_HOME, script }).catch((e) => {
    console.error(`exercises: could not write the verdict command: ${e.message}`);
    return verdictFiles(path.resolve(CACHE_HOME));
  });
}

// What an exercise outside its repo is given about that repo, or null. A failure
// costs the context, never the chat or the grading.
async function repoContext(exReal, settings, options) {
  try {
    return await agentContext(await placeOf(exReal, settings, await loadMoves(LSP_CONFIG_HOME)), { ...options, served: ROOT });
  } catch (e) {
    console.error(`exercises: no repo context for ${exReal}: ${e.message}`);
    return null;
  }
}

// How a chat is started so that it can record a verdict: {command, env}. Only a
// chat in an exercise folder is changed.
async function chatVerdict(command, folder, resume) {
  const settings = await effectiveSettings();
  const exercise = settings['exercises.enabled'] ? await exercises.exerciseForChat(folder) : null;
  if (!exercise) return { command, env: {} };
  const files = await verdictLauncher();
  const env = { GMD_CHAT_NOTE: files.noteFile };
  if (!/^\s*claude(\s|$)/.test(command) || !existsSync(files.noteFile)) return { command, env };
  const supported = await claudeFlags();
  const knowsVerdict = !!resume && await sessionKnowsVerdict(exercise.real, resume);
  const context = await repoContext(exercise.real, settings, { chat: true, command });
  if (context) {
    const cacheHome = path.resolve(CACHE_HOME);
    const start = await withContext(command, context, { cacheHome, cwd: exercise.cwd, supported });
    // Two files, as both kinds of chat can start at once in one exercise.
    const noteFile = contextFile(cacheHome, context, knowsVerdict ? 'graded-context.md' : 'context.md');
    await replaceFile(noteFile, knowsVerdict ? `${start.text}\n` : `${chatNote(files.launcher)}\n${start.text}\n`, 0o600);
    // Every resume needs the file again: the flags of the last start are gone.
    // The note is left out for a session that has it, so only the file is passed.
    const full = chatLaunchCommand(start.command, { ...files, noteFile, resume, knowsVerdict: false, supported, flags: start.flags });
    // The owner's own --append-system-prompt wins: folders, memory and the variable, but not our text.
    const ownPrompt = command.includes('--append-system-prompt');
    return { command: full, env: ownPrompt || full.includes(noteFile) ? { ...env, GMD_EXERCISE_CONTEXT: '1' } : env };
  }
  return { command: chatLaunchCommand(command, { ...files, resume, knowsVerdict, supported }), env };
}

const MAX_VERDICT_MESSAGE = 2000;

// The newest attempt, when it is this same verdict sent again a moment ago.
async function isRepeat(exAbs, { verdict, message, session_id }) {
  const text = await fs.readFile(path.join(exAbs, '.grade', 'attempts.jsonl'), 'utf8').catch(() => '');
  let last = null;
  try { last = JSON.parse(text.trimEnd().split('\n').at(-1)); } catch { /* none, or a torn line */ }
  return last?.event === 'graded' && last.verdict === verdict && last.message === message && last.session_id === session_id
    && Date.now() - Date.parse(last.ts) < CHAT_REPEAT_MS;
}

// A check done in a chat, sent by `gh-md-editor verdict`. The chat may run anywhere,
// so chat.enabled does not matter here.
async function apiExerciseVerdict(req, res) {
  const exAbs = await readExerciseBody(req, res);
  if (!exAbs) return;
  const { verdict, message } = req.json;
  if (verdict !== 'pass' && verdict !== 'retry') return sendJson(res, 400, { error: "verdict must be 'pass' or 'retry'" });
  if (typeof message !== 'string' || !message.trim()) return sendJson(res, 400, { error: 'message is empty' });
  if (message.length > MAX_VERDICT_MESSAGE) return sendJson(res, 400, { error: `message is over ${MAX_VERDICT_MESSAGE} characters` });
  if (!(await fs.stat(exAbs).catch(() => null))?.isDirectory()) return sendJson(res, 404, { error: 'the exercise is gone' });
  const end = await exercises.beginGrade(exAbs);
  if (!end) return sendJson(res, 409, { error: 'the exercise is gone or being deleted' });
  try {
    const id = req.json.session_id;
    const row = { event: 'graded', verdict, message, session_id: /^[A-Za-z0-9_-]{1,128}$/.test(typeof id === 'string' ? id : '') ? id : null, via: 'chat', knowsVerdict: true };
    if (await isRepeat(exAbs, row)) return sendJson(res, 200, { ok: true, verdict, repeated: true });
    const now = await recordAttempt(await realOf(exAbs), row);
    const kind = verdict === 'pass' ? 'confetti' : 'shake';
    chatEffect = { kind, at: Date.now() };
    // The command sends a real path; the page knows the folder as it is served.
    const served = (await exercises.exerciseForChat(now))?.cwd ?? now;
    broadcastEvent({ t: 'effect', kind, exercise: toClientPath(served) });
    return sendJson(res, 200, { ok: true, verdict, repeated: false });
  } finally {
    end();
  }
}

// Turn one stdout line of the grader into something a person can watch.
// stream-json lines (Claude Code and look-alikes) become their text or the
// tool being used; anything else is shown as it is.
function graderDisplay(obj) {
  if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
    const out = [];
    for (const c of obj.message.content) {
      if (c.type === 'text' && c.text) out.push(c.text);
      else if (c.type === 'tool_use') {
        const input = c.input ?? {};
        const what = input.command ?? input.file_path ?? input.path ?? input.pattern ?? '';
        out.push(`> ${c.name}${what ? ` ${String(what).slice(0, 160)}` : ''}`);
      }
    }
    return out.join('\n');
  }
  if (obj.type === 'system' && obj.subtype === 'init') return '> grader started';
  return '';
}

// The verdict is the last line of the final text that parses as JSON with a
// verdict field. Scanned bottom-up so chatter before it does not matter.
function parseVerdict(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).reverse();
  for (const l of lines) {
    const m = l.match(/\{.*\}/);
    if (!m) continue;
    try {
      const v = JSON.parse(m[0]);
      if (v && (v.verdict === 'pass' || v.verdict === 'retry')) return v;
    } catch { /* not the verdict line */ }
  }
  return null;
}

function graderArgv(cmd, prompt, model) {
  const fill = (s) => String(s).replaceAll('{prompt}', prompt).replaceAll('{model}', model);
  if (Array.isArray(cmd) && cmd.length > 0) return { file: fill(cmd[0]), args: cmd.slice(1).map(fill) };
  // A string runs through the shell; the prompt goes in through $GMD_GRADER_PROMPT
  // rather than being spliced into the command line, so quoting cannot break it.
  return { file: process.env.SHELL || '/bin/sh', args: ['-lc', String(cmd).replaceAll('{model}', model).replaceAll('{prompt}', '"$GMD_GRADER_PROMPT"')] };
}

async function apiExerciseGrade(req, res) {
  const exAbs = await readExerciseBody(req, res);
  if (!exAbs) return;
  const settings = await effectiveSettings();
  const endGrade = await exercises.beginGrade(exAbs);
  if (!endGrade) return sendJson(res, 409, { error: 'the exercise is gone or being deleted' });
  res.on('close', endGrade);
  let prompt = '';
  try { prompt = await fs.readFile(path.join(exAbs, '.grade', 'prompt.md'), 'utf8'); } catch { /* fall through */ }
  if (!prompt.trim()) prompt = String(settings['exercises.graderPrompt'] || '') || DEFAULT_GRADER_PROMPT;
  // For the chat this grading can become later; the grading itself ignores it.
  prompt = `${prompt.trimEnd()}\n\n${graderNote((await verdictLauncher()).launcher)}`;
  const exReal = await realOf(exAbs);
  let graderCommand = settings['exercises.graderCommand'];
  const context = startsClaude(graderCommand) ? await repoContext(exReal, settings, { chat: false, command: graderCommand }) : null;
  if (context) {
    const start = await graderWithContext(graderCommand, context, { cacheHome: path.resolve(CACHE_HOME), cwd: exAbs, supported: await claudeFlags() });
    graderCommand = start.command;
    if (start.promptText) prompt = `${start.promptText}\n\n${prompt}`;
  }
  const { file, args } = graderArgv(graderCommand, prompt, String(settings['exercises.model'] || 'claude-sonnet-5-5'));

  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
  const emit = (o) => { try { res.write(JSON.stringify(o) + '\n'); } catch { /* client gone */ } };

  let child;
  try {
    child = spawn(file, args, {
      cwd: exAbs,
      env: { ...process.env, GMD_GRADING: '1', GMD_EXERCISE_DIR: exAbs, GMD_GRADER_PROMPT: prompt, ...(context ? { GMD_EXERCISE_CONTEXT: '1' } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    emit({ t: 'done', verdict: null, message: `could not start the grader: ${e?.message ?? e}` });
    return res.end();
  }
  let sessionId = null;
  let resultText = null;
  let rawTail = '';
  let pending = '';
  const onLine = (line) => {
    if (!line.trim()) return;
    let obj = null;
    try { obj = JSON.parse(line); } catch { /* plain text */ }
    if (obj && typeof obj === 'object') {
      if (typeof obj.session_id === 'string') sessionId = obj.session_id;
      if (obj.type === 'result' && typeof obj.result === 'string') resultText = obj.result;
      const shown = graderDisplay(obj);
      if (shown) emit({ t: 'line', text: shown });
      return;
    }
    rawTail = (rawTail + line + '\n').slice(-20000);
    emit({ t: 'line', text: line });
  };
  child.stdout.on('data', (d) => {
    pending += d.toString();
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    for (const p of parts) onLine(p);
  });
  child.stderr.on('data', (d) => emit({ t: 'line', text: d.toString().trimEnd(), err: true }));
  // Closing the dialog aborts the fetch; the grader is not worth finishing then.
  res.on('close', () => { if (child.exitCode === null) try { child.kill('SIGTERM'); } catch {} });
  child.on('error', (e) => {
    emit({ t: 'done', verdict: null, message: `could not start the grader: ${e?.message ?? e}` });
    res.end();
  });
  child.on('close', async (code) => {
    if (pending) onLine(pending);
    const v = parseVerdict(resultText ?? rawTail);
    if (!v) {
      emit({ t: 'done', verdict: null, message: `The grader finished (exit ${code}) without a verdict line.`, session_id: sessionId });
      return res.end();
    }
    const sid = typeof v.session_id === 'string' ? v.session_id : sessionId;
    let message = String(v.message ?? '');
    let now = exReal;
    try {
      now = await recordAttempt(exReal, { event: 'graded', verdict: v.verdict, message, session_id: sid, knowsVerdict: true });
    } catch (e) {
      console.error(`exercises: the verdict '${v.verdict}' for ${exReal} was not saved: ${e.message}`);
      message = `${message}\n\nThis result was not saved: ${e.message}.`.trim();
    }
    const movedTo = now === exReal ? undefined : toClientPath(now);
    broadcastEvent({ t: 'effect', kind: v.verdict === 'pass' ? 'confetti' : 'shake', exercise: movedTo ?? toClientPath(exAbs) });
    emit({ t: 'done', verdict: v.verdict, message, session_id: sid, movedTo });
    res.end();
  });
}

// --- language servers (opt-in) ----------------------------------------------
// The browser speaks LSP to a server process running here, through a bridge
// that owns everything the stock @codemirror/lsp-client cannot do: answering
// the server's own requests (settings included), turning TypeScript 7's pull
// diagnostics into the push notifications the client renders, keeping
// gitignored folders out of navigation results, and tracking progress so the
// status bar can say "indexing". Never started on its own: only on a user
// action, or on opening a file in a workspace where the user started that
// server before (the remembered autoStart list). One process per
// (kind, folder) lives until Stop or this process exits.
//
// Control plane (HTTP):
//   GET    /api/lsp              → {servers:[entry], kinds:{kind: public spec}}
//   POST   /api/lsp              {kind, folder, allowDownload?, workspace?} → entry,
//                                or 409 {needsDownload, command} when nothing local;
//                                a start with a workspace is remembered for autostart
//   DELETE /api/lsp?id=x[&forget=1] → 204 once the process is gone; forget drops
//                                it from the workspace's autostart list
//   POST   /api/lsp/restart      {id} → entry of the new process
//   POST   /api/lsp/autostart    {workspace, path} → {started:[entry]}
//   GET    /api/lsp/offer?path=  → {offers:[{kind, label, folder, available, install}]}
//   GET    /api/lsp/log?server=x → text: stderr, window/logMessage, bridge events
//   GET    /api/lsp/schema-catalog → the SchemaStore catalog, cached on disk
//   GET    /api/lsp/schema-resolve?workspace=&ref= → {url, name} for a schema
//                                URL or a path (absolute, ~/, or workspace-relative)
//   GET    /api/lsp/settings?workspace=  → stored settings plus the effective tree
//   PATCH  /api/lsp/settings     {workspace, shared?, servers?, autoStart?}
//                                (JSON merge patch; null deletes a key)
// Data plane (WS): /api/lsp?id=<id>; one WS text message = one JSON-RPC body.

// One entry per server the IDE knows how to run. Fields:
//   label        shown in the palette, the panel and the status bar
//   extensions   file extension → LSP language id the editor announces
//   filenames    exact basename → language id (Dockerfile, .bashrc)
//   globs        basename glob with * → language id (*.dockerfile)
//   bin, args    the local command; minMajor rejects older binaries
//   lookup       where the local command is looked for, in order:
//                'node_modules' (<folder>/node_modules/.bin) and 'path'
//   download     what runs when nothing is local, only after the user agrees
//   bundled      a server that ships in this package: its file, relative to
//                this one, run with the node that runs the IDE. Replaces bin,
//                args, lookup and download, so it is always available. The
//                file must be listed under `files` in package.json
//   sections     the settings sections the server reads, for the settings UI
//   defaults     settings tree merged under the user's own
//   derive(ctx)  settings computed per start: ctx = {shared, folderAbs,
//                ignoredRel}; shared holds cross-server choices such as the
//                Python interpreter (shared.python.interpreter) and JSON/YAML
//                schema maps (shared.schemas)
//   pushOnInit   also send workspace/didChangeConfiguration right after the
//                editor's `initialized`, for servers that never pull
//   initOptions(settings)  initializationOptions merged into initialize
//   onSettings(s)  runs after initialized and after every settings push, for
//                what a server takes besides settings (JSON schema associations)
//   settingsAtInit  the server reads initializationOptions only, so the
//                user's `settings` for it go there, under any name
//   install      how to install a server that is never downloaded; shown in
//                the start menus and in the start error
//   marker       a file (go.mod) that must exist in the file's folder or above
//                for the editor to offer the server; it starts in that folder
//   explicitOnly never offered for an open file; started from the palette or
//                the panel only
//   tools        [{bin, gives, install}] helpers the server runs from PATH;
//                the status bar says which are missing
//   argsFor(folderAbs)  args computed per folder, used instead of args when
//                the binary is found locally (jdtls: its -data index folder)
//   spawnEnv({shared})  async; extra environment for the process, from a
//                toolchain chosen per workspace (gopls: shared.go.binary)
const LSP_KINDS = {
  tsgo: {
    label: 'TypeScript 7 (tsgo)',
    language: 'typescript',
    languages: ['typescript', 'javascript'],
    // TS 7 needs the *react ids to parse JSX.
    extensions: {
      ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
      js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
    },
    filenames: {},
    globs: {},
    bin: 'tsc',
    args: ['--lsp', '--stdio'],
    // Older `tsc` binaries are everywhere and have no --lsp; only 7+ counts.
    minMajor: 7,
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'typescript@7.0.2', 'tsc', '--lsp', '--stdio'], package: 'typescript@7.0.2' },
    sections: ['typescript', 'javascript'],
    defaults: {},
  },
  ty: {
    label: 'Python (ty)',
    language: 'python',
    languages: ['python'],
    extensions: { py: 'python', pyi: 'python' },
    filenames: {},
    globs: {},
    bin: 'ty',
    args: ['server'],
    lookup: ['node_modules', 'path'],
    download: { via: 'uvx', bin: 'uvx', args: ['ty@1.3.0', 'server'], package: 'ty@1.3.0' },
    sections: ['ty'],
    defaults: {},
    derive({ shared, script }) {
      const interpreter = script?.python ?? shared?.python?.interpreter;
      const environment = {
        ...(typeof interpreter === 'string' && interpreter ? { python: interpreter } : {}),
        ...(script ? { root: scriptRoots(script.scope.folder) } : {}),
      };
      // ty takes the nearest parent pyproject.toml as its project and skips what
      // git ignores there, which is where exercises live, so references missed
      // the exercise's own files. `include`, an absolute pattern, keeps the
      // project's other folders out. Not for a lone script: its folder can be a
      // whole home.
      const src = script?.scope.exercise
        ? { src: { 'respect-ignore-files': false, include: [folderPattern(script.scope.folder)] } }
        : {};
      const configuration = { ...(Object.keys(environment).length ? { environment } : {}), ...src };
      return Object.keys(configuration).length ? { ty: { configuration } } : {};
    },
  },
  yaml: {
    label: 'YAML (yaml-language-server)',
    language: 'yaml',
    languages: ['yaml'],
    extensions: { yml: 'yaml', yaml: 'yaml' },
    filenames: {},
    globs: {},
    bin: 'yaml-language-server',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'yaml-language-server@2.0.0', 'yaml-language-server', '--stdio'], package: 'yaml-language-server@2.0.0' },
    sections: ['yaml'],
    // SchemaStore matching is built in: Compose, GitHub workflows and dbt
    // project and properties files get their schema by file name.
    defaults: {
      yaml: { validate: true, hover: true, completion: true, format: { enable: true }, schemaStore: { enable: true } },
    },
    derive({ shared }) {
      return { yaml: { schemas: lspYamlSchemas(lspSchemaPicks(shared, 'yaml')) } };
    },
  },
  json: {
    label: 'JSON (vscode-json-language-server)',
    language: 'json',
    languages: ['json', 'jsonc'],
    extensions: { json: 'json', jsonc: 'jsonc' },
    filenames: {},
    globs: {},
    bin: 'vscode-json-language-server',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'vscode-langservers-extracted@4.10.0', 'vscode-json-language-server', '--stdio'], package: 'vscode-langservers-extracted@4.10.0' },
    sections: ['json'],
    // This server never pulls settings, and validation turns off on the
    // first push that lacks json.validate.enable, so it is always sent.
    defaults: {
      json: { validate: { enable: true }, format: { enable: true }, schemaDownload: { enable: true } },
    },
    derive({ shared }) {
      const picks = lspSchemaPicks(shared, 'json');
      return { json: { schemas: Object.entries(picks).map(([file, url]) => ({ fileMatch: [file], url })) } };
    },
    pushOnInit: true,
    initOptions: () => ({ provideFormatter: true }),
    // SchemaStore is not built into this server; the bridge pushes the
    // catalog's file name associations itself.
    onSettings: (s) => lspPushJsonAssociations(s),
  },
  dockerfile: {
    label: 'Dockerfile (docker-langserver)',
    language: 'dockerfile',
    languages: ['dockerfile'],
    extensions: { dockerfile: 'dockerfile', containerfile: 'dockerfile' },
    filenames: { Dockerfile: 'dockerfile', Containerfile: 'dockerfile' },
    globs: { 'Dockerfile.*': 'dockerfile', 'Containerfile.*': 'dockerfile' },
    bin: 'docker-langserver',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'dockerfile-language-server-nodejs@0.15.0', 'docker-langserver', '--stdio'], package: 'dockerfile-language-server-nodejs@0.15.0' },
    sections: ['docker'],
    defaults: {},
    pushOnInit: true,
  },
  bash: {
    label: 'Bash (bash-language-server)',
    language: 'shellscript',
    languages: ['shellscript'],
    extensions: { sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript', ksh: 'shellscript' },
    filenames: Object.fromEntries([
      '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases',
      '.profile', '.kshrc', '.envrc', '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.zlogout',
    ].map((n) => [n, 'shellscript'])),
    globs: {},
    bin: 'bash-language-server',
    args: ['start'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'bash-language-server@5.8.1', 'bash-language-server', 'start'], package: 'bash-language-server@5.8.1' },
    sections: ['bashIde'],
    defaults: {},
    // The server runs these itself, from PATH; without them it still serves
    // hover, completion and symbols.
    tools: [
      { bin: 'shellcheck', gives: 'diagnostics', install: 'apt install shellcheck, brew install shellcheck' },
      { bin: 'shfmt', gives: 'formatting', install: 'apt install shfmt, brew install shfmt' },
    ],
  },
  // Go and Rust servers are system binaries tied to a toolchain: found on
  // PATH or not offered, never downloaded.
  gopls: {
    label: 'Go (gopls)',
    language: 'go',
    languages: ['go', 'go.mod', 'go.sum', 'go.work'],
    extensions: { go: 'go' },
    filenames: { 'go.mod': 'go.mod', 'go.sum': 'go.sum', 'go.work': 'go.work' },
    globs: {},
    bin: 'gopls',
    args: [],
    lookup: ['path'],
    install: 'go install golang.org/x/tools/gopls@latest',
    // Offered for a file only inside a module; started in that module.
    marker: 'go.mod',
    sections: ['gopls'],
    defaults: {},
    // shared.go.binary (the Go picker): its bin dir goes first on PATH and
    // GOROOT is set, so gopls builds and type-checks with that toolchain.
    spawnEnv: goSpawnEnv,
  },
  'rust-analyzer': {
    label: 'Rust (rust-analyzer)',
    language: 'rust',
    languages: ['rust'],
    extensions: { rs: 'rust' },
    filenames: {},
    globs: {},
    bin: 'rust-analyzer',
    args: [],
    lookup: ['path'],
    install: 'rustup component add rust-analyzer rust-src',
    // Needs cargo and rust-src and can use several GB: never offered, only
    // started from the palette or the panel.
    explicitOnly: true,
    sections: ['rust-analyzer'],
    defaults: {},
  },
  svelte: {
    label: 'Svelte (svelte-language-server)',
    language: 'svelte',
    languages: ['svelte'],
    extensions: { svelte: 'svelte' },
    filenames: {},
    globs: {},
    bin: 'svelteserver',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'svelte-language-server@0.18.8', 'svelteserver', '--stdio'], package: 'svelte-language-server@0.18.8' },
    sections: ['svelte', 'typescript', 'javascript'],
    defaults: {},
  },
  html: {
    label: 'HTML (vscode-html-language-server)',
    language: 'html',
    languages: ['html'],
    extensions: { html: 'html', htm: 'html' },
    filenames: {},
    globs: {},
    bin: 'vscode-html-language-server',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'vscode-langservers-extracted@4.10.0', 'vscode-html-language-server', '--stdio'], package: 'vscode-langservers-extracted@4.10.0' },
    sections: ['html', 'css', 'javascript'],
    // Hover, completion and formatting; HTML itself has no diagnostics or
    // go to definition in this server, only the embedded CSS and script.
    defaults: { html: { validate: { scripts: true, styles: true } } },
    initOptions: () => ({ provideFormatter: true, embeddedLanguages: { css: true, javascript: true } }),
  },
  css: {
    label: 'CSS (vscode-css-language-server)',
    language: 'css',
    languages: ['css', 'scss', 'less'],
    extensions: { css: 'css', scss: 'scss', less: 'less' },
    filenames: {},
    globs: {},
    bin: 'vscode-css-language-server',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'vscode-langservers-extracted@4.10.0', 'vscode-css-language-server', '--stdio'], package: 'vscode-langservers-extracted@4.10.0' },
    sections: ['css', 'scss', 'less'],
    // Lint only runs when the pulled section says validate: true.
    defaults: { css: { validate: true }, scss: { validate: true }, less: { validate: true } },
    initOptions: () => ({ provideFormatter: true }),
  },
  php: {
    label: 'PHP (intelephense)',
    language: 'php',
    languages: ['php'],
    extensions: { php: 'php', phtml: 'php' },
    filenames: {},
    globs: {},
    bin: 'intelephense',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'intelephense@1.18.5', 'intelephense', '--stdio'], package: 'intelephense@1.18.5' },
    sections: ['intelephense'],
    defaults: {},
  },
  lua: {
    label: 'Lua (lua-language-server)',
    language: 'lua',
    languages: ['lua'],
    extensions: { lua: 'lua' },
    filenames: {},
    globs: {},
    bin: 'lua-language-server',
    args: [],
    lookup: ['path'],
    install: 'brew install lua-language-server, or the release tarball from github.com/LuaLS/lua-language-server',
    sections: ['Lua'],
    defaults: {},
  },
  clangd: {
    label: 'C and C++ (clangd)',
    language: 'cpp',
    languages: ['c', 'cpp'],
    extensions: { c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp' },
    filenames: {},
    globs: {},
    bin: 'clangd',
    args: [],
    lookup: ['path'],
    // The clangd wheel on PyPI is a single static binary (about 25 MB).
    download: { via: 'uvx', bin: 'uvx', args: ['--from', 'clangd==22.1.1', 'clangd'], package: 'clangd==22.1.1' },
    sections: [],
    settingsAtInit: true,
    defaults: {},
  },
  jdtls: {
    label: 'Java (jdtls)',
    language: 'java',
    languages: ['java'],
    extensions: { java: 'java' },
    filenames: {},
    globs: {},
    bin: 'jdtls',
    args: [],
    // jdtls keeps its index in a data folder; one per project folder, under
    // the cache, so two projects never share or lock one index.
    dataDirFor: (folderAbs) => path.join(CACHE_HOME, 'jdtls', crypto.createHash('sha1').update(folderAbs).digest('hex').slice(0, 16)),
    argsFor: (folderAbs) => ['-data', LSP_KINDS.jdtls.dataDirFor(folderAbs)],
    lookup: ['path'],
    install: 'brew install jdtls, or the snapshot tarball from download.eclipse.org/jdtls (the current snapshot needs Java 25; point JAVA_HOME at it)',
    // A JVM: seconds to start and several hundred MB. Never offered for an
    // open file; started from the palette or the panel only.
    explicitOnly: true,
    sections: ['java'],
    defaults: {},
  },
  toml: {
    label: 'TOML (taplo)',
    language: 'toml',
    languages: ['toml'],
    extensions: { toml: 'toml' },
    filenames: {},
    globs: {},
    bin: 'taplo',
    args: ['lsp', 'stdio'],
    // PATH only: the npm @taplo/cli build ships without the language server
    // ("the LSP is not part of this build"), so an npx fallback would never start.
    lookup: ['path'],
    install: 'cargo install taplo-cli --locked --features lsp, or the release binary from github.com/tamasfe/taplo',
    sections: ['evenBetterToml'],
    defaults: {},
  },
  terraform: {
    label: 'Terraform (terraform-ls)',
    language: 'terraform',
    languages: ['terraform', 'terraform-vars'],
    extensions: { tf: 'terraform', tfvars: 'terraform-vars' },
    filenames: {},
    globs: {},
    bin: 'terraform-ls',
    args: ['serve'],
    lookup: ['path'],
    install: 'brew install hashicorp/tap/terraform-ls, or the release zip from releases.hashicorp.com/terraform-ls',
    sections: ['terraform'],
    // terraform-ls has no didChangeConfiguration handler (its docs/SETTINGS.md).
    settingsAtInit: true,
    defaults: {},
  },
  perl: {
    label: 'Perl (Perl Navigator)',
    language: 'perl',
    languages: ['perl'],
    extensions: { pl: 'perl', pm: 'perl', t: 'perl' },
    filenames: {},
    globs: {},
    bin: 'perlnavigator',
    args: ['--stdio'],
    lookup: ['node_modules', 'path'],
    download: { via: 'npx', bin: 'npx', args: ['-y', '--prefer-offline', '-p', 'perlnavigator-server@0.8.20', 'perlnavigator', '--stdio'], package: 'perlnavigator-server@0.8.20' },
    // Syntax checks run `perl -c`; without perl on PATH only navigation works.
    tools: [{ bin: 'perl', gives: 'diagnostics', install: 'apt install perl, brew install perl' }],
    sections: ['perlnavigator'],
    defaults: {},
  },
  // Hover and completion, from a dictionary of every LookML parameter. See
  // docs/architecture/language-servers.md for how the dictionary is made.
  lookml: {
    label: 'LookML',
    language: 'lookml',
    languages: ['lookml'],
    extensions: { lkml: 'lookml', lookml: 'lookml' },
    filenames: {},
    globs: {},
    bundled: 'lookml/server.mjs',
    sections: ['lookml'],
    // Off: only the dictionary in this package is used and nothing is downloaded.
    defaults: { lookml: { dictionary: { autoUpdate: true } } },
    initOptions: (settings) => ({ dictionary: { autoUpdate: settings.lookml?.dictionary?.autoUpdate !== false } }),
  },
};

// --- JSON and YAML schemas -----------------------------------------------------
// The schema picker saves one choice per file in shared.schemas, keyed by the
// file's path relative to the served root: {"<path>": {url, name}}. Each
// server matches a pattern against the end of the document's URI, so the
// relative path selects exactly that file whatever folder the server runs in.

const LSP_SCHEMA_EXT = { yaml: /\.ya?ml$/i, json: /\.jsonc?$/i };

function lspSchemaPicks(shared, lang) {
  const out = {};
  const all = isPlainObj(shared?.schemas) ? shared.schemas : {};
  for (const [file, pick] of Object.entries(all)) {
    const url = typeof pick === 'string' ? pick : pick?.url;
    if (typeof url === 'string' && url && LSP_SCHEMA_EXT[lang].test(file)) out[file] = url;
  }
  return out;
}

// dbt's profiles.yml is not in the SchemaStore catalog; dbt-jsonschema ships
// one schema for it, only in its latest_fusion folder. That file has no
// properties and additionalProperties false, so it rejects every profile
// name. A small local wrapper supplies the profiles.yml shape (profile name ->
// target + outputs) and takes the connection fields from the upstream file
// through a remote $ref; the language server fetches that file itself.
const DBT_PROFILES_SCHEMA = 'https://raw.githubusercontent.com/dbt-labs/dbt-jsonschema/main/schemas/latest_fusion/profiles-latest-fusion.json';
const DBT_PROFILES_WRAPPER = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'dbt profiles.yml',
  type: 'object',
  properties: {
    config: { type: 'object', description: 'Global dbt settings (legacy location; dbt 1.8+ reads these from dbt_project.yml flags).' },
  },
  additionalProperties: {
    type: 'object',
    description: 'A dbt profile. dbt_project.yml selects it with `profile:`.',
    required: ['outputs'],
    properties: {
      target: { type: 'string', description: 'The output dbt uses when no --target is given.' },
      outputs: {
        type: 'object',
        description: 'Named connection targets, such as dev and prod.',
        additionalProperties: { $ref: `${DBT_PROFILES_SCHEMA}#/definitions/DbConfig` },
      },
    },
  },
};

// Written on demand under the config home, so it needs no shipped file.
function lspDbtProfilesSchemaUrl() {
  const file = path.join(LSP_CONFIG_HOME, 'cache', 'dbt-profiles.schema.json');
  const text = JSON.stringify(DBT_PROFILES_WRAPPER, null, 2);
  try {
    if (readFileSync(file, 'utf8') !== text) throw new Error('stale');
  } catch {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  }
  return pathToFileURL(file).href;
}

// yaml.schemas is {schemaUrl: [patterns]}. Several matching entries are
// combined, so the built-in profiles.yml mapping steps aside once any
// profiles.yml has a choice of its own. A pick of the upstream profiles file
// is redirected to the wrapper for the same reason the default is.
function lspYamlSchemas(picks) {
  const out = {};
  for (const [file, picked] of Object.entries(picks)) {
    const url = picked === DBT_PROFILES_SCHEMA ? lspDbtProfilesSchemaUrl() : picked;
    (out[url] ??= []).push(`/${file}`);
  }
  if (!Object.keys(picks).some((f) => /(^|\/)profiles\.ya?ml$/.test(f))) {
    (out[lspDbtProfilesSchemaUrl()] ??= []).push('profiles.yml', 'profiles.yaml');
  }
  return out;
}

const SCHEMA_CATALOG_URL = 'https://www.schemastore.org/api/json/catalog.json';
const SCHEMA_CATALOG_MAX_AGE = 7 * 24 * 3600 * 1000;
let schemaCatalogMem = null; // {at, data}
let schemaCatalogFetch = null;

// The SchemaStore catalog, cached on disk under the config home and refreshed
// after a week; a stale copy is used when the network is down.
async function lspSchemaCatalog() {
  if (IS_DEMO) throw new Error('a practice space asks nothing from the network');
  if (schemaCatalogMem && Date.now() - schemaCatalogMem.at < SCHEMA_CATALOG_MAX_AGE) return schemaCatalogMem.data;
  const file = path.join(LSP_CONFIG_HOME, 'cache', 'schemastore-catalog.json');
  if (!schemaCatalogMem) {
    try {
      const st = await fs.stat(file);
      schemaCatalogMem = { at: st.mtimeMs, data: JSON.parse(await fs.readFile(file, 'utf8')) };
      if (Date.now() - schemaCatalogMem.at < SCHEMA_CATALOG_MAX_AGE) return schemaCatalogMem.data;
    } catch { /* no cache yet */ }
  }
  schemaCatalogFetch ??= (async () => {
    try {
      const r = await fetch(SCHEMA_CATALOG_URL, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      if (!Array.isArray(data?.schemas)) throw new Error('no schemas array');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(data), 'utf8');
      schemaCatalogMem = { at: Date.now(), data };
      return data;
    } catch (e) {
      if (schemaCatalogMem) return schemaCatalogMem.data;
      throw new Error(`could not fetch the SchemaStore catalog: ${e.message}`);
    } finally {
      schemaCatalogFetch = null;
    }
  })();
  return schemaCatalogFetch;
}

// A schema the user types into the picker: an http(s) or file URL, an
// absolute path, a ~/ path, or a path relative to the workspace. Paths become
// file:// URLs, the form both servers load. The schema must exist and, when it
// is JSON, parse; its title (if any) names the pick. yaml-language-server also
// reads schemas written in YAML, so a .yaml schema is only checked to exist.
async function lspResolveSchemaRef(ref, workspaceAbs) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new Error('enter a schema URL or a file path');
  let text;
  let url;
  if (/^https?:\/\//i.test(raw)) {
    url = new URL(raw).href;
    let r;
    try {
      r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch (e) {
      throw new Error(`could not fetch ${url}: ${e.cause?.message ?? e.message}`);
    }
    if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}`);
    text = await r.text();
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(raw) && !/^file:/i.test(raw) && !/^[a-z]:[\\/]/i.test(raw)) {
    throw new Error('only http(s) URLs, file URLs and file paths are supported');
  } else {
    const abs = /^file:/i.test(raw)
      ? fileURLToPath(raw)
      : raw === '~' || raw.startsWith('~/')
        ? path.join(os.homedir(), raw.slice(1))
        : path.resolve(workspaceAbs, raw);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      throw new Error(`no such file: ${abs}`);
    }
    if (!st.isFile()) throw new Error(`not a file: ${abs}`);
    text = await fs.readFile(abs, 'utf8');
    url = pathToFileURL(abs).href;
  }
  let title = '';
  try {
    const j = JSON.parse(text);
    if (typeof j?.title === 'string') title = j.title.trim();
  } catch (e) {
    if (/\.json$/i.test(new URL(url).pathname)) throw new Error(`not valid JSON: ${e.message}`);
  }
  const base = decodeURIComponent(new URL(url).pathname.split('/').pop() || url);
  return { url, name: title ? `${title} (${base})` : base };
}

// json/schemaAssociations replaces the previous set on every send. The JSON
// server combines every association that matches a file, so a file with a
// picked schema is excluded from the catalog's patterns.
async function lspPushJsonAssociations(s) {
  if (!s.initResult || s.state !== 'running') return;
  let catalog;
  try {
    catalog = await lspSchemaCatalog();
  } catch (e) {
    return lspLog(s, 'bridge', e.message);
  }
  const picked = Object.keys(lspSchemaPicks(s.sharedSettings, 'json')).map((f) => `!${f}`);
  const assoc = [];
  for (const e of catalog.schemas) {
    const globs = (e.fileMatch ?? []).filter((g) => typeof g === 'string' && /\.json[c5]?$|\*$/i.test(g) && !/\.ya?ml$/i.test(g));
    if (globs.length && typeof e.url === 'string') assoc.push({ fileMatch: [...globs, ...picked], uri: e.url });
  }
  lspLog(s, 'config', `push json/schemaAssociations (${assoc.length} SchemaStore entries)`);
  lspSendServer(s, { jsonrpc: '2.0', method: 'json/schemaAssociations', params: [assoc] });
}

// What the browser may see of the registry: no functions, no local paths.
function lspKindsPublic() {
  const out = {};
  for (const [kind, k] of Object.entries(LSP_KINDS)) {
    out[kind] = {
      label: k.label,
      language: k.language,
      languages: k.languages,
      extensions: k.extensions,
      filenames: k.filenames,
      globs: k.globs,
      sections: k.sections,
      download: k.download ? { via: k.download.via, command: lspCommandLine(k.download.bin, k.download.args) } : null,
      // PATH only; a project's node_modules copy is found at start.
      onPath: !!(k.bundled || findOnPath(k.bin)),
      install: k.install ?? null,
      explicitOnly: !!k.explicitOnly,
      marker: k.marker ?? null,
      tools: (k.tools ?? []).map((t) => ({ ...t, found: !!findOnPath(t.bin) })),
    };
  }
  return out;
}

// The language id `spec` announces for a file, or null when it does not
// serve that file.
function lspLanguageIdFor(spec, filePath) {
  const base = path.basename(filePath);
  if (Object.hasOwn(spec.filenames, base)) return spec.filenames[base];
  const dot = base.lastIndexOf('.');
  if (dot >= 0) {
    const ext = base.slice(dot + 1).toLowerCase();
    if (Object.hasOwn(spec.extensions, ext)) return spec.extensions[ext];
  }
  for (const [glob, id] of Object.entries(spec.globs)) {
    const re = new RegExp('^' + glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    if (re.test(base)) return id;
  }
  return null;
}

// Responses to these get locations inside gitignored folders removed.
const LSP_LOCATION_METHODS = new Set([
  'textDocument/definition',
  'textDocument/declaration',
  'textDocument/typeDefinition',
  'textDocument/implementation',
  'textDocument/references',
  'workspace/symbol',
]);
// A definition that filters down to nothing keeps its original answer.
const LSP_KEEP_IF_EMPTY = new Set([
  'textDocument/definition',
  'textDocument/declaration',
  'textDocument/typeDefinition',
  'textDocument/implementation',
]);

const lspServers = new Map();
let lspSeq = 0;
// Numbers each editor socket, so its request ids get a namespace of their own.
let lspSockSeq = 0;

// A reloaded page or a second window starts its ids from 0 again, so the
// browser's own id cannot be what the server answers to: a late answer meant
// for the old page would resolve the new page's request of the same number.
// The server sees `editor<n>:<id>`; the browser gets its own id back.
function lspServerId(sock, id) {
  return `editor${sock.n}:${typeof id}:${id}`;
}
const lspWss = new WebSocketServer({ noServer: true });

// --- file → language associations -------------------------------------------
// An escape hatch for files whose extension picks the wrong grammar. It rides
// in VS Code's own settings.json files under a key only this editor reads, so
// one file can configure both tools and VS Code ignores the extra key:
//
//   "gh-md-editor.files.associations": {
//     "**/macros/**/*.sql": "Jinja",
//     "*.yml.j2": "YAML"
//   }
//
// Values are a language name from the language picker (case-insensitive), a
// VS Code language id, or a file extension. Read on every request, so an edit
// applies on the next reload with no restart. Later files win, key by key:
// VS Code's user settings, then this editor's own user settings, then the
// served folder's .vscode/settings.json.

const LANG_ASSOC_KEY = 'gh-md-editor.files.associations';
// An array in VS Code keybindings.json shape, concatenated across files.
const KEYBINDINGS_KEY = 'gh-md-editor.keybindings';

// VS Code's own user-level files: read for their values, never written.
function vscodeUserSettingsFiles() {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Code', 'User', 'settings.json'),
    path.join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json'),
    path.join(appData, 'Code', 'User', 'settings.json'),
    // VS Code Remote's per-machine settings, the user level on a remote host.
    path.join(home, '.vscode-server', 'data', 'Machine', 'settings.json'),
  ];
}

// The only two files the Settings UI ever writes. The workspace is the one the
// browser has open (`?folder=`), not the served root: a server rooted at ~/dev
// with ~/dev/app open must read ~/dev/app/.vscode/settings.json.
const userSettingsFile = () => path.join(LSP_CONFIG_HOME, 'settings.json');
const workspaceSettingsFile = (wsAbs) => path.join(wsAbs, '.vscode', 'settings.json');

function langAssocFiles(wsAbs) {
  return [...vscodeUserSettingsFiles(), userSettingsFile(), workspaceSettingsFile(wsAbs)];
}

const SECRET_KEYS = new Set(['sync.password', 'learnerSearch.apiKey']);

// The same files also carry VS Code's scrollbar width, which the overview
// ruler copies; the prefixed key wins so the two editors can differ.
const SCROLLBAR_KEY = 'editor.scrollbar.verticalScrollbarSize';
const SCROLLBAR_KEYS = [SCROLLBAR_KEY, 'gh-md-editor.editor.scrollbar.verticalScrollbarSize'];
const SCROLLBAR_MIN = 4;
const SCROLLBAR_MAX = 100;
const SCROLLBAR_DEFAULT = 14;
// VS Code editor keys the browser acts on (save participants, inlay hints),
// read top-level and inside `[python]`-style language blocks.
const EDITOR_KEYS = ['editor.formatOnSave', 'editor.codeActionsOnSave', 'editor.inlayHints.enabled', 'editor.inlayHints.maximumLength'];

function editorKeysIn(obj) {
  const out = {};
  if (!isPlainObj(obj)) return out;
  for (const k of EDITOR_KEYS) {
    let v = obj[k];
    // The nested form, {"editor": {"formatOnSave": true}}, is valid too.
    if (v === undefined) v = k.split('.').reduce((o, part) => (isPlainObj(o) ? o[part] : undefined), obj);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// Every key the Settings UI may write. Anything else in a file is left alone.
const SETTINGS_KEYS = [LANG_ASSOC_KEY, ...SCROLLBAR_KEYS];
// A settings key as VS Code spells them: dotted words, no `[lang]` block.
// The browser's schema decides which of them mean anything; the server only
// refuses shapes that could not be a setting at all.
const SETTING_KEY_RE = /^[A-Za-z][\w-]*(?:\.[\w-]+)*$/;
const SETTING_VALUE_MAX = 64 * 1024;

function settingsKeysIn(obj) {
  const out = {};
  if (!isPlainObj(obj)) return out;
  for (const [k, v] of Object.entries(obj)) if (SETTING_KEY_RE.test(k) && !SECRET_KEYS.has(k)) out[k] = v;
  return out;
}

// Reads every settings file in precedence order (later wins) and reports, per
// file, the values of the keys this editor reads, plus what they add up to.
// An out-of-range width is clamped rather than dropped, and said so in
// `errors`, so a typo such as 200 still shows up as a visible problem.
async function collectSettings(wsAbs) {
  const associations = {};
  const merged = {};
  const editor = { global: {}, languages: {} };
  let scrollbarSize = null;
  const sources = [];
  const errors = [];
  const layers = [];
  const user = userSettingsFile();
  const workspace = workspaceSettingsFile(wsAbs);
  for (const file of langAssocFiles(wsAbs)) {
    const scope = file === workspace ? 'workspace' : file === user ? 'user' : 'vscode';
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch { continue; }
    let doc;
    try { doc = parseJsonc(text); } catch (e) {
      errors.push({ file, error: `not valid JSON: ${e.message}` });
      layers.push({ file, scope, values: {}, error: `not valid JSON: ${e.message}` });
      continue;
    }
    if (!isPlainObj(doc)) continue;
    Object.assign(editor.global, editorKeysIn(doc));
    const values = {};
    for (const [key, block] of Object.entries(doc)) {
      const langs = key.startsWith('[') ? [...key.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]) : [];
      for (const lang of langs) {
        if (UNSAFE_KEYS.has(lang)) continue;
        editor.languages[lang] = { ...editor.languages[lang], ...editorKeysIn(block), ...settingsKeysIn(block) };
      }
      // Every plain top-level key, so the Settings UI and the browser see the
      // whole layer and not only the keys this server knows by name.
      if (!langs.length && SECRET_KEYS.has(key)) values[`${key}Set`] = !!doc[key];
      else if (!langs.length && SETTING_KEY_RE.test(key)) {
        values[key] = doc[key];
        // Shortcuts add up across files instead of replacing: an entry synced
        // in VS Code's settings and a host-local one both apply, in file order.
        if (key === KEYBINDINGS_KEY && Array.isArray(doc[key])) {
          merged[key] = [...(Array.isArray(merged[key]) ? merged[key] : []), ...doc[key]];
        } else merged[key] = doc[key];
      }
    }
    for (const k of SCROLLBAR_KEYS) {
      const n = doc[k];
      if (n === undefined) continue;
      values[k] = n;
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        errors.push({ file, key: k, error: `${k} must be a number, got ${JSON.stringify(n)}; ignored` });
        continue;
      }
      const clamped = Math.min(SCROLLBAR_MAX, Math.max(SCROLLBAR_MIN, Math.round(n)));
      if (clamped !== n) errors.push({ file, key: k, error: `${k} is ${n}, outside ${SCROLLBAR_MIN}..${SCROLLBAR_MAX}; using ${clamped}` });
      scrollbarSize = clamped;
    }
    const map = doc[LANG_ASSOC_KEY];
    if (map !== undefined) {
      values[LANG_ASSOC_KEY] = map;
      if (!isPlainObj(map)) errors.push({ file, key: LANG_ASSOC_KEY, error: `${LANG_ASSOC_KEY} must be an object` });
      else {
        sources.push(file);
        for (const [pattern, lang] of Object.entries(map)) {
          if (typeof lang === 'string' && pattern) associations[pattern] = lang;
        }
      }
    }
    layers.push({ file, scope, values });
  }
  editor.all = merged;
  return { associations, scrollbarSize, editor, sources, errors, layers, user, workspace };
}

async function apiLangAssociations(res, params) {
  const wsAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!wsAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  const { associations, scrollbarSize, editor, sources, errors } = await collectSettings(wsAbs);
  return sendJson(res, 200, { key: LANG_ASSOC_KEY, associations, scrollbarSize, editor, sources, errors });
}

// --- Settings UI: read, write one key, and open the JSON file --------------
//   GET  /api/settings?workspace=      → layers, effective values, file paths
//   PUT  /api/settings {workspace, scope: 'user'|'workspace', key, value}
//        value null (or the default, or an empty object) removes the key
//   POST /api/settings/file {workspace, scope} → {path}, creating `{}` if missing
// The written file is always one of the two fixed paths, never one the client
// names. The edit keeps every comment and the rest of the formatting, because
// the workspace file is usually shared with VS Code.

function settingsTarget(body) {
  const wsAbs = lspWorkspaceAbs(body?.workspace);
  if (!wsAbs) return { error: 'workspace is outside the served root' };
  if (body?.scope === 'user') return { file: userSettingsFile(), wsAbs };
  if (body?.scope === 'workspace') return { file: workspaceSettingsFile(wsAbs), wsAbs };
  return { error: "scope must be 'user' or 'workspace'" };
}

async function apiSettingsGet(res, params) {
  const wsAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!wsAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  const c = await collectSettings(wsAbs);
  const settings = await effectiveSettings();
  const home = checkHome(settings[HOME_KEY], settings);
  const about = { file: c.layers.find((l) => l.scope === 'user')?.file ?? c.user, key: HOME_KEY };
  return sendJson(res, 200, {
    keys: SETTINGS_KEYS,
    scrollbar: { min: SCROLLBAR_MIN, max: SCROLLBAR_MAX, default: SCROLLBAR_DEFAULT },
    effective: { associations: c.associations, scrollbarSize: c.scrollbarSize },
    errors: home.error ? [...c.errors, { ...about, error: home.error }] : c.errors,
    warnings: home.warning ? [{ ...about, warning: home.warning }] : [],
    layers: c.layers,
    files: { user: toClientPath(c.user), workspace: toClientPath(c.workspace) },
  });
}

function settingsValueError(key, value) {
  if (value === null) return null;
  if (key === LANG_ASSOC_KEY) {
    if (!isPlainObj(value)) return `${key} must be an object of glob → language`;
    for (const [k, v] of Object.entries(value)) {
      if (!k || UNSAFE_KEYS.has(k) || typeof v !== 'string' || !v) return `${key}: every entry needs a pattern and a language`;
    }
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < SCROLLBAR_MIN || value > SCROLLBAR_MAX) {
    return `${key} must be a whole number from ${SCROLLBAR_MIN} to ${SCROLLBAR_MAX}`;
  }
  return null;
}

const settingsChains = new Map();

async function apiSettingsPut(req, res) {
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return sendJson(res, 400, { error: 'invalid JSON body' }); }
  const t = settingsTarget(body);
  if (t.error) return sendJson(res, 400, { error: t.error });
  const { key } = body;
  let value = body.value === undefined ? null : body.value;
  if (typeof key !== 'string' || !SETTING_KEY_RE.test(key) || UNSAFE_KEYS.has(key)) return sendJson(res, 400, { error: `not a settings key: ${key}` });
  if (JSON.stringify(value).length > SETTING_VALUE_MAX) return sendJson(res, 400, { error: `${key}: value too large` });
  const bad = SETTINGS_KEYS.includes(key) ? settingsValueError(key, value) : null;
  if (bad) return sendJson(res, 400, { error: bad });
  // The default or an empty map is the same as not setting it, as in VS Code.
  if (key === SCROLLBAR_KEY && value === SCROLLBAR_DEFAULT) value = null;
  if (isPlainObj(value) && !Object.keys(value).length) value = null;
  if (body.scope === 'workspace') {
    const st = await fs.stat(t.wsAbs).catch(() => null);
    if (!st?.isDirectory()) return sendJson(res, 400, { error: 'workspace is not a folder' });
  }
  const file = t.file;
  if (key === HOME_KEY) {
    if (file !== userSettingsFile()) return sendJson(res, 400, { error: `${key} can only be saved in the user settings` });
    const { error } = checkHome(value, await effectiveSettings());
    if (error) return sendJson(res, 400, { error });
  }
  if (SECRET_KEYS.has(key) && file !== userSettingsFile()) return sendJson(res, 400, { error: `${key} can only be saved in the user settings` });
  if (file === userSettingsFile()) {
    try { await searchKey.saving(await effectiveSettings(), { [key]: value }); } catch { return sendJson(res, 500, { error: 'the settings folder cannot be written' }); }
  }
  const prev = settingsChains.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    let text = '';
    try { text = await fs.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!text.trim() && value === null) return { changed: false };
    const out = jsoncSetKey(text, key, value);
    if (out === text) return { changed: false };
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, out, { mode: file === userSettingsFile() ? 0o600 : 0o666 });
    await commitTemp(tmp, file);
    return { changed: true };
  });
  settingsChains.set(file, next);
  next.finally(() => { if (settingsChains.get(file) === next) settingsChains.delete(file); }).catch(() => {});
  try {
    const r = await next;
    if (r.changed) lspSettingsFileSaved(file);
    // The exercise engine keys are edited here too; tell open pages to re-read them.
    if (r.changed && /^(exercises|chat)\./.test(key)) broadcastEvent({ t: 'settings' });
    return sendJson(res, 200, { ok: true, ...r, path: toClientPath(file) });
  } catch (e) {
    return sendJson(res, e.status ?? 500, { error: String(e?.message ?? e) });
  }
}

async function apiSettingsFile(req, res) {
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8')); } catch { return sendJson(res, 400, { error: 'invalid JSON body' }); }
  const t = settingsTarget(body);
  if (t.error) return sendJson(res, 400, { error: t.error });
  let created = false;
  try {
    await fs.access(t.file);
  } catch {
    await fs.mkdir(path.dirname(t.file), { recursive: true });
    // 'wx' so a file that appeared in the meantime is never truncated.
    await fs.writeFile(t.file, '{}\n', { flag: 'wx', mode: t.file === userSettingsFile() ? 0o600 : 0o666 }).then(() => { created = true; }, () => {});
  }
  return sendJson(res, 200, { path: toClientPath(t.file), created });
}

// --- minimal JSONC editor -----------------------------------------------------
// Sets or removes one top-level key in a settings.json while leaving every
// other byte alone: comments, blank lines, indentation, trailing commas, CRLF.
// The scan skips strings and comments, so a `}` or `"` inside either is inert.

function jsoncError(msg) {
  const e = new Error(`cannot edit settings.json: ${msg}`);
  e.status = 409;
  return e;
}

// Past whitespace and comments, starting at i.
function jsoncSkip(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw jsoncError('unterminated comment');
      i = end + 2;
      continue;
    }
    return i;
  }
}

function jsoncString(text, i) {
  let j = i + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
  if (j >= text.length) throw jsoncError('unterminated string');
  return j + 1;
}

// End of the value that starts at i.
function jsoncValueEnd(text, i) {
  const c = text[i];
  if (c === '"') return jsoncString(text, i);
  if (c === '{' || c === '[') {
    let depth = 0;
    for (let j = i; j < text.length;) {
      const d = text[j];
      if (d === '"') { j = jsoncString(text, j); continue; }
      if (d === '/' && (text[j + 1] === '/' || text[j + 1] === '*')) { j = jsoncSkip(text, j); continue; }
      if (d === '{' || d === '[') depth++;
      else if (d === '}' || d === ']') { depth--; if (depth === 0) return j + 1; }
      j++;
    }
    throw jsoncError('unbalanced brackets');
  }
  let j = i;
  while (j < text.length && !/[\s,}\]/]/.test(text[j])) j++;
  if (j === i) throw jsoncError(`unexpected character at offset ${i}`);
  return j;
}

// The top-level object's members: where each key starts, its value's span,
// and the comma that follows it, if any.
function jsoncMembers(text) {
  const open = jsoncSkip(text, 0);
  if (text[open] !== '{') throw jsoncError('the file is not a JSON object');
  const props = [];
  let i = jsoncSkip(text, open + 1);
  while (text[i] !== '}') {
    if (i >= text.length) throw jsoncError('unterminated object');
    if (text[i] !== '"') throw jsoncError(`expected a key at offset ${i}`);
    const keyStart = i;
    const keyEnd = jsoncString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd));
    i = jsoncSkip(text, keyEnd);
    if (text[i] !== ':') throw jsoncError(`expected ':' at offset ${i}`);
    const valueStart = jsoncSkip(text, i + 1);
    const valueEnd = jsoncValueEnd(text, valueStart);
    i = jsoncSkip(text, valueEnd);
    let comma = -1;
    if (text[i] === ',') { comma = i; i = jsoncSkip(text, i + 1); }
    props.push({ key, keyStart, valueStart, valueEnd, comma });
    if (comma === -1 && text[i] !== '}') throw jsoncError(`expected ',' or '}' at offset ${i}`);
  }
  return { open, close: i, props };
}

const lineStartOf = (text, i) => text.lastIndexOf('\n', i - 1) + 1;

// The file's own indent, read off the first indented line inside the object
// (a comment counts), so a member added to `{ // note }` lines up with it.
function jsoncIndentUnit(text, members) {
  const inner = text.slice(members.open + 1, members.close).split('\n').slice(1);
  for (const line of inner) {
    const ws = /^([ \t]+)\S/.exec(line);
    if (ws) return ws[1];
  }
  return '    ';
}

function jsoncFormat(value, indent, unit, eol) {
  return JSON.stringify(value, null, unit).split('\n').join(eol + indent);
}

function jsoncSetKey(text, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (!text.trim()) {
    if (value === null) return text;
    return `{${eol}    ${JSON.stringify(key)}: ${jsoncFormat(value, '    ', '    ', eol)}${eol}}${eol}`;
  }
  const m = jsoncMembers(text);
  const unit = jsoncIndentUnit(text, m);
  const hits = m.props.filter((p) => p.key === key);
  let out;
  if (value !== null && hits.length) {
    // JSON.parse keeps the last duplicate, so that is the one that counts.
    const p = hits[hits.length - 1];
    const ls = lineStartOf(text, p.keyStart);
    const indent = /^[ \t]*$/.test(text.slice(ls, p.keyStart)) ? text.slice(ls, p.keyStart) : unit;
    out = text.slice(0, p.valueStart) + jsoncFormat(value, indent, unit, eol) + text.slice(p.valueEnd);
  } else if (value !== null) {
    const entry = `${JSON.stringify(key)}: ${jsoncFormat(value, unit, unit, eol)}`;
    const last = m.props[m.props.length - 1];
    if (!last) {
      // Empty object, maybe holding comments: the member goes on its own line
      // just before the closing brace.
      const head = text.slice(0, m.close).replace(/[ \t]*(\r?\n[ \t]*)*$/, '');
      out = head + eol + unit + entry + eol + text.slice(m.close);
    } else {
      // After the last member, past its comma and any comment on the same
      // line, so `"a": 1, // note` keeps its note.
      let at = last.comma === -1 ? last.valueEnd : last.comma + 1;
      let k = at;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      if (text[k] === '/' && text[k + 1] === '/') { while (k < text.length && text[k] !== '\n' && text[k] !== '\r') k++; at = k; }
      else if (text[k] === '/' && text[k + 1] === '*') {
        const end = text.indexOf('*/', k + 2);
        if (end !== -1 && !text.slice(k, end).includes('\n')) at = end + 2;
      }
      const ls = lineStartOf(text, last.keyStart);
      const ws = text.slice(ls, last.keyStart);
      const indent = /^[ \t]+$/.test(ws) ? ws : unit;
      // A member on the same line as `{` (a one-line object) still gets its own line.
      const sameLine = !text.slice(m.open, m.close).includes('\n');
      // A file that ends its members with a trailing comma keeps doing so.
      const piece = eol + indent + entry + (last.comma !== -1 ? ',' : '');
      out = last.comma === -1
        ? text.slice(0, last.valueEnd) + ',' + text.slice(last.valueEnd, at) + piece + (sameLine ? eol : '') + text.slice(at)
        : text.slice(0, at) + piece + (sameLine ? eol : '') + text.slice(at);
    }
  } else {
    if (!hits.length) return text;
    // Remove from the end, so earlier offsets stay valid.
    out = text;
    for (let h = hits.length - 1; h >= 0; h--) {
      const p = hits[h];
      let from = p.keyStart;
      let to = p.comma !== -1 ? p.comma + 1 : p.valueEnd;
      // A `//` note on the member's own line describes it and goes with it.
      let le = to;
      while (le < out.length && (out[le] === ' ' || out[le] === '\t')) le++;
      if (out[le] === '/' && out[le + 1] === '/') while (le < out.length && out[le] !== '\n' && out[le] !== '\r') le++;
      const eolLen = out[le] === '\n' ? 1 : out[le] === '\r' && out[le + 1] === '\n' ? 2 : le >= out.length ? 0 : -1;
      const ls = lineStartOf(out, p.keyStart);
      if (eolLen >= 0 && ls > m.open && /^[ \t]*$/.test(out.slice(ls, p.keyStart))) {
        // The member had the line to itself: the whole line goes.
        from = ls;
        to = le + eolLen;
      } else if (eolLen >= 0) to = le;
      out = out.slice(0, from) + out.slice(to);
      // The last member leaves its predecessor holding a comma with nothing
      // after it; drop just that character, never the comment beside it.
      const prev = m.props[m.props.indexOf(p) - 1];
      if (p.comma === -1 && prev && prev.comma !== -1 && !hits.includes(prev)) {
        out = out.slice(0, prev.comma) + out.slice(prev.comma + 1);
      }
    }
  }
  // The edit must parse and must say exactly what was asked, or nothing is written.
  let doc;
  try { doc = parseJsonc(out); } catch (e) { throw jsoncError(`the edit would not parse (${e.message})`); }
  const got = doc?.[key];
  if (value === null ? got !== undefined : JSON.stringify(got) !== JSON.stringify(value)) throw jsoncError('the edit did not take');
  return out;
}

// --- per-workspace settings ---------------------------------------------------
// Stored per user, never inside the project: one JSON file per workspace,
// keyed by a hash of the workspace's absolute path.

const LSP_CONFIG_HOME = process.env.GH_MD_EDITOR_HOME
  ? path.join(process.env.GH_MD_EDITOR_HOME, 'config')
  : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'gh-md-editor');

// dbt engine manager for the served root: inert until /api/dbt/start.
// One dbt engine per workspace (the browser's ?folder=), created on its first
// request: a server rooted above several dbt projects serves each its own.
// The browser names its workspace as /api/dbt/@<encoded folder>/<route>.
const dbtManagers = new Map(); // realpath of the workspace -> manager
function dbtManagerFor(ws) {
  const abs = lspWorkspaceAbs(ws);
  if (!abs) return null;
  let real = abs;
  try { real = realpathSync(abs); } catch {}
  let m = dbtManagers.get(real);
  if (!m) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/');
    const pre = !rel ? '' : rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel;
    m = createDbtManager({ root: real, configHome: LSP_CONFIG_HOME, pre });
    dbtManagers.set(real, m);
  }
  return m;
}
async function dbtRoute(req, res, url) {
  let ws = '';
  const seg = /^\/api\/dbt\/@([^/]*)\//.exec(url.pathname);
  if (seg) {
    try { ws = decodeURIComponent(seg[1]); } catch { return sendJson(res, 400, { error: 'bad workspace' }); }
    url = new URL(url);
    url.pathname = '/api/dbt/' + url.pathname.slice(seg[0].length);
  }
  const m = dbtManagerFor(ws);
  if (!m) return sendJson(res, 400, { error: 'workspace outside the served root' });
  return m.handle(req, res, url, { signal: requestSignal(req, res), readBody, sendJson });
}
process.on('exit', () => { for (const m of dbtManagers.values()) m.killAll(); });

function lspSettingsFile(wsAbs) {
  const key = crypto.createHash('sha256').update(wsAbs).digest('hex').slice(0, 16);
  return path.join(LSP_CONFIG_HOME, 'workspaces', `${key}.json`);
}

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// RFC 7386 JSON merge patch: objects merge, null deletes, anything else
// replaces. Also how the user's tree is laid over the defaults.
function lspMergePatch(target, patch) {
  if (!isPlainObj(patch)) return patch;
  const out = isPlainObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (v === null) delete out[k];
    else out[k] = lspMergePatch(out[k], v);
  }
  return out;
}

function lspEmptySettings(wsAbs) {
  return { folder: wsAbs, autoStart: [], shared: {}, servers: {} };
}

async function lspReadSettings(wsAbs) {
  const file = lspSettingsFile(wsAbs);
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return lspEmptySettings(wsAbs);
  }
  try {
    const d = JSON.parse(raw);
    return {
      folder: wsAbs,
      autoStart: Array.isArray(d.autoStart) ? d.autoStart.filter((a) => a && Object.hasOwn(LSP_KINDS, a.kind) && typeof a.folder === 'string') : [],
      shared: isPlainObj(d.shared) ? d.shared : {},
      servers: isPlainObj(d.servers) ? d.servers : {},
    };
  } catch (e) {
    console.error(`language server settings: ${file} is not valid JSON, ignoring it: ${e.message}`);
    return lspEmptySettings(wsAbs);
  }
}

// Writes for one file run one after another, each read-modify-write whole,
// so two quick PATCHes cannot drop each other's change.
const lspSettingsChains = new Map();

function lspUpdateSettings(wsAbs, mutate) {
  const file = lspSettingsFile(wsAbs);
  const prev = lspSettingsChains.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const cur = await lspReadSettings(wsAbs);
    const updated = mutate(cur) ?? cur;
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, file);
    return updated;
  });
  lspSettingsChains.set(file, next);
  next.finally(() => { if (lspSettingsChains.get(file) === next) lspSettingsChains.delete(file); }).catch(() => {});
  return next;
}

// Every first key segment some server reads its settings under.
const LSP_SECTIONS = new Set(Object.values(LSP_KINDS).flatMap((k) => k.sections ?? []));

// Server settings from the settings.json files, in the same order as
// collectSettings (VS Code user, this editor's user, workspace; later wins).
// Flat keys such as `yaml.schemaStore.enable` and nested
// objects both become one tree.
async function lspFileSettings(wsAbs) {
  let tree = {};
  for (const file of langAssocFiles(wsAbs)) {
    let doc;
    try { doc = parseJsonc(await fs.readFile(file, 'utf8')); } catch { continue; }
    if (!isPlainObj(doc)) continue;
    for (const [key, value] of Object.entries(doc)) {
      const parts = key.split('.');
      if (!LSP_SECTIONS.has(parts[0]) || parts.some((p) => !p || UNSAFE_KEYS.has(p))) continue;
      let patch = value === null ? undefined : value;
      for (let i = parts.length - 1; i >= 0; i--) patch = { [parts[i]]: patch };
      tree = lspMergeFile(tree, patch);
    }
  }
  return tree;
}

// Like lspMergePatch, but null is a value, not a delete; files only add.
function lspMergeFile(target, patch, derived) {
  if (patch === undefined) return target;
  if (Array.isArray(patch) && Array.isArray(target) && Array.isArray(derived)) {
    // An array the bridge also derives is extended, so a user's list cannot
    // drop what the bridge put there.
    return [...new Set([...target, ...patch])];
  }
  if (!isPlainObj(patch)) return patch;
  const out = isPlainObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = lspMergeFile(out[k], v, isPlainObj(derived) ? derived[k] : undefined);
  }
  return out;
}

// The stored settings plus the settings.json tree, for lspEffectiveSettings.
async function lspLoadSettings(wsAbs) {
  const [stored, files, user] = await Promise.all([lspReadSettings(wsAbs), lspFileSettings(wsAbs), readUserSettings()]);
  return { ...stored, files, custom: customServers(user, LSP_KINDS, lspMergeFile) };
}

// defaults, then what the bridge derives for this folder, then settings.json,
// then the user's own settings for this server, then the per-workspace store.
function lspEffectiveSettings(kind, settings, folderAbs, ignored, script = null, project = null) {
  const spec = LSP_KINDS[kind];
  const ignoredRel = ignored.map((d) => path.relative(folderAbs, d).split(path.sep).join('/'));
  const derived = spec.derive ? spec.derive({ shared: settings.shared, folderAbs, ignoredRel, script }) : {};
  const files = {};
  for (const sec of spec.sections ?? []) if (settings.files && Object.hasOwn(settings.files, sec)) files[sec] = settings.files[sec];
  const fromFiles = lspMergeFile(lspMergePatch(spec.defaults ?? {}, derived), files, derived);
  const base = spec.settingsAtInit ? fromFiles : lspMergeFile(fromFiles, settings.custom?.servers[kind]?.settings, derived);
  const merged = lspMergePatch(base, settings.servers?.[kind] ?? {});
  // A script's own environment beats what the workspace set for its project.
  const out = script ? lspMergePatch(merged, derived) : merged;
  // What ty would read in the project, for an exercise kept outside it.
  return project ? underTySettings(project, out, lspMergePatch) : out;
}

// workspace/configuration: a dotted section walks the tree; no section is the
// whole tree; a missing key answers null.
function lspConfigSection(tree, section) {
  if (!section) return tree;
  let cur = tree;
  for (const part of String(section).split('.')) {
    if (!isPlainObj(cur) || !Object.hasOwn(cur, part)) return null;
    cur = cur[part];
  }
  return cur === undefined ? null : cur;
}

// --- server log ----------------------------------------------------------------

const LSP_LOG_MAX = 200_000;
const LSP_STDERR_TAIL = 2_000;

function lspLog(s, tag, text) {
  const t = new Date().toISOString().slice(11, 23);
  const body = String(text).replace(/\s+$/, '');
  s.log = (s.log + `[${t}] ${tag}: ${body}\n`).slice(-LSP_LOG_MAX);
}

const lspShort = (v, n = 600) => {
  const j = JSON.stringify(v) ?? 'undefined';
  return j.length > n ? `${j.slice(0, n)}... (${j.length} chars)` : j;
};

function findOnPath(bin) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      try {
        accessSync(p, fsConstants.X_OK);
        if (statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

function binMajorVersion(bin) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(0);
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10_000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(0); });
    child.on('close', () => {
      clearTimeout(timer);
      const m = /(\d+)\.\d+/.exec(out);
      resolve(m ? Number(m[1]) : 0);
    });
  });
}

// The spec's lookup order (default <folder>/node_modules/.bin, then PATH).
// null when nothing qualifies. `placed` is the exercise the folder is, when it
// is kept outside its project: that project's programs come before PATH.
async function lspResolveLocal(spec, folderAbs, placed = null) {
  if (spec.bundled) {
    const file = path.join(__dirname, spec.bundled);
    return existsSync(file) ? { cmd: process.execPath, args: [file], via: 'bundled' } : null;
  }
  const candidates = [];
  for (const where of spec.lookup ?? ['node_modules', 'path']) {
    if (where === 'node_modules') {
      const local = path.join(folderAbs, 'node_modules', '.bin', spec.bin);
      try {
        accessSync(local, fsConstants.X_OK);
        candidates.push({ path: local, via: 'node_modules' });
      } catch {}
      for (const dir of programFolders(placed)) {
        const file = path.join(dir, spec.bin);
        try {
          accessSync(file, fsConstants.X_OK);
          candidates.push({ path: file, via: 'node_modules' });
        } catch {}
      }
    } else if (where === 'path') {
      const onPathBin = findOnPath(spec.bin);
      if (onPathBin) candidates.push({ path: onPathBin, via: 'path' });
    }
  }
  for (const c of candidates) {
    if (spec.minMajor && (await binMajorVersion(c.path)) < spec.minMajor) continue;
    return { cmd: c.path, args: spec.argsFor ? spec.argsFor(folderAbs) : spec.args, via: c.via };
  }
  return null;
}

function lspCommandLine(cmd, args) {
  return [cmd, ...args].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');
}

// Directories git ignores under the folder, as absolute paths. Empty when the
// folder is not inside a work tree. `--directory` collapses a wholly ignored
// directory to one entry, so node_modules costs one line, not thousands.
function lspIgnoredDirs(folderAbs) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
        cwd: folderAbs,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return resolve([]);
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 20_000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve([]); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve([]);
      // Only folders strictly below this one: an entry naming the folder
      // itself or a parent would hide every result the server gives. (When
      // the folder sits inside an ignored folder, git refuses the listing
      // outright, exit 128, and nothing is filtered.)
      const dirs = out.split('\0').filter((p) => p.endsWith('/')).map((p) => path.join(folderAbs, p.slice(0, -1)))
        .filter((d) => d.startsWith(folderAbs + path.sep));
      resolve(dirs);
    });
  });
}

// The ignored folders change under a running server: a `.venv` or `tmp/`
// made after it started would otherwise never be filtered. Listed again at
// most this often, in the background, when the editor asks for locations;
// that answer still uses the old list, the next ones the new.
const LSP_IGNORED_TTL_MS = 30_000;
// For an exercise kept outside its project: the folders its project ignores,
// so a package's own files stay out of its results as they do inside.
const lspIgnoredFor = (kind, folderAbs, workspaceAbs, placed) => (placed
  ? ignoredBeside(placed, kind, LSP_KINDS[kind], folderAbs, workspaceAbs, ROOT, lspIgnoredDirs)
  : lspIgnoredDirs(folderAbs));
function lspRefreshIgnored(s) {
  // Script servers filter nothing; see lspStart.
  if (s.script || s.ignoredRefresh || Date.now() - s.ignoredAt < LSP_IGNORED_TTL_MS) return;
  s.ignoredRefresh = lspIgnoredFor(s.kind, s.folderAbs, s.workspaceAbs, s.placed).then((dirs) => {
    s.ignored = dirs;
    s.ignoredAt = Date.now();
    s.ignoredRefresh = null;
  });
}

// An ignored folder stops being ignored for a server while the editor has a
// file under it open: the user is working there, so that file's diagnostics
// and the folder's navigation results are wanted. Nothing else under it is
// ever opened, so the server still only sees what the user opens.
function lspUriIgnored(s, uri) {
  if (!s.ignored.length || typeof uri !== 'string' || !uri.startsWith('file:')) return false;
  let p;
  try { p = fileURLToPath(uri); } catch { return false; }
  const dir = s.ignored.find((d) => p === d || p.startsWith(d + path.sep));
  if (!dir) return false;
  for (const o of s.openDocs()) {
    try {
      if (fileURLToPath(o).startsWith(dir + path.sep)) return false;
    } catch {}
  }
  return true;
}

// The only thing keeping gitignored folders out of navigation results: the
// bridge sends no server an exclude list, and an exclude setting is no
// guarantee a server stops indexing a folder.
function lspFilterLocations(s, method, result) {
  if (!result || !s.ignored.length) return result;
  const uriOf = (x) => x?.targetUri ?? x?.uri ?? x?.location?.uri;
  if (!Array.isArray(result)) {
    // A lone Location or LocationLink, even inside an ignored dir, stays as is:
    // dropping it would empty the result, and a definition is never emptied.
    return result;
  }
  const kept = result.filter((x) => !lspUriIgnored(s, uriOf(x)));
  if (!kept.length && LSP_KEEP_IF_EMPTY.has(method)) return result;
  return kept;
}

// What the status bar shows. `state` is the process (starting, running,
// stopping, exited); `status` is what the user cares about.
function lspStatus(s) {
  if (s.state === 'exited') return s.stopRequested ? 'stopped' : 'crashed';
  if (s.state === 'stopping') return 'stopping';
  if (s.state === 'starting' || (s.initSent && !s.initResult)) return 'starting';
  if (!s.initResult) return 'waiting';
  if (s.progress.size || s.script?.state === 'building') return 'indexing';
  return 'ready';
}

function lspEntry(s) {
  const rel = s.folderAbs === ROOT ? '' : path.relative(ROOT, s.folderAbs);
  const last = [...s.progress.values()].pop();
  return {
    id: s.id,
    kind: s.kind,
    label: LSP_KINDS[s.kind].label,
    language: LSP_KINDS[s.kind].language,
    languages: LSP_KINDS[s.kind].languages,
    folder: rel.startsWith('..') ? s.folderAbs : rel,
    workspace: toClientPath(s.workspaceAbs),
    // Serves one project's exercises, not those of a project nested in its folder.
    exercises: !!s.placed && s.placed.shared === s.folderAbs,
    rootUri: s.rootUri,
    pid: s.pid,
    rssMB: s.rssMB ?? null,
    state: s.state,
    status: lspStatus(s),
    progress: last ? { title: last.title ?? '', message: last.message ?? '', percentage: last.percentage ?? null }
      : s.script?.state === 'building' ? { title: `installing packages for ${s.script.name}`, message: '', percentage: null } : null,
    ...(s.script ? { script: { name: s.script.name, state: s.script.state, error: s.script.error, python: s.script.python } } : {}),
    resolvedVia: s.via,
    command: s.command,
    startedAt: s.startedAt,
    stderrTail: s.stderrTail.slice(-LSP_STDERR_TAIL),
    ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
  };
}

function lspSendServer(s, msg) {
  if (!s.child.stdin.writable) return;
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  s.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  s.child.stdin.write(body);
}

function lspSendBrowser(s, msg) {
  const ws = s.socket?.ws;
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

// The answer a server gets for a request the editor never answered: the
// editor detached, or it took longer than 10 s.
function lspFallbackReply(method, why) {
  if (method === 'workspace/applyEdit') return { result: { applied: false, failureReason: why } };
  return { error: { code: -32601, message: why } };
}

// A server request handed to the editor; answered by the fallback if the
// editor goes away or stays silent.
function lspForwardToBrowser(s, msg) {
  const timer = setTimeout(() => {
    if (!s.forwarded.delete(msg.id)) return;
    lspLog(s, 'bridge', `${msg.method} (id ${msg.id}) got no editor answer in 10 s; answered for it`);
    lspSendServer(s, { jsonrpc: '2.0', id: msg.id, ...lspFallbackReply(msg.method, 'the editor did not answer') });
  }, 10_000);
  s.forwarded.set(msg.id, { method: msg.method, timer });
  lspSendBrowser(s, msg);
}

function lspFailForwarded(s, why) {
  for (const [id, f] of s.forwarded) {
    clearTimeout(f.timer);
    lspSendServer(s, { jsonrpc: '2.0', id, ...lspFallbackReply(f.method, why) });
  }
  s.forwarded.clear();
}

// workspace/didChangeWatchedFiles, the way VS Code feeds it. Servers only
// learn that a package was installed (`uv add`, `npm i`, `go get`) through
// this notification; without it their import resolution stays as it was at
// startup until a restart. The bridge advertises dynamic registration, and
// once a server registers watchers it watches the server's folder, plus any
// relative-pattern base outside it (a server's library roots), and forwards
// every change. Servers filter by their own globs, so no glob matching here.
// Package folders (site-packages, node_modules, Go's module cache) are
// watched at their top level only: an install always creates a new
// top-level entry there (foo/, foo-1.0.dist-info/), and walking them would
// exhaust inotify watches.
const LSP_WATCH_SKIP = new Set(['.git', '.hg', '.svn', '__pycache__', '.mypy_cache', '.ruff_cache', '.pytest_cache', '.tox', '.nox']);
const LSP_WATCH_SHALLOW = new Set(['site-packages', 'dist-packages', 'node_modules']);
const LSP_WATCH_MAX_DIRS = 4000;

function lspWatchStart(s) {
  const regs = s.watchRegs;
  if (!regs?.size) return lspWatchStop(s);
  const roots = new Set([s.folderAbs]);
  for (const watchers of regs.values()) {
    for (const w of watchers) {
      const base = typeof w?.globPattern === 'object' ? w.globPattern.baseUri : null;
      const uri = typeof base === 'string' ? base : base?.uri;
      if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
      try {
        const abs = fileURLToPath(uri);
        if (abs !== s.folderAbs && !abs.startsWith(s.folderAbs + path.sep)) roots.add(abs);
      } catch {}
    }
  }
  if (!s.watch) s.watch = { dirs: new Map(), pending: new Map(), timer: null, capped: false };
  for (const r of roots) lspWatchDir(s, r, lspWatchDepth(r));
}

// Infinity for ordinary trees; 0 for a package folder, whose own top level
// is the only thing an install changes.
function lspWatchDepth(dir) {
  const parts = dir.split(path.sep);
  return parts.some((p) => LSP_WATCH_SHALLOW.has(p)) ? 0 : Infinity;
}

function lspWatchDir(s, dir, depth) {
  const w = s.watch;
  if (!w || w.dirs.has(dir)) return;
  if (w.dirs.size >= LSP_WATCH_MAX_DIRS) {
    if (!w.capped) lspLog(s, 'bridge', `file watching stopped adding folders at ${LSP_WATCH_MAX_DIRS}`);
    w.capped = true;
    return;
  }
  let watcher;
  try {
    watcher = fsWatch(dir, { persistent: false }, (type, name) => {
      if (name) lspWatchEvent(s, dir, String(name), depth);
    });
  } catch { return; }
  watcher.on('error', () => { watcher.close(); w.dirs.delete(dir); });
  w.dirs.set(dir, watcher);
  if (depth <= 0) return;
  fs.readdir(dir, { withFileTypes: true }).then((ents) => {
    for (const e of ents) {
      if (!e.isDirectory() || LSP_WATCH_SKIP.has(e.name)) continue;
      const child = path.join(dir, e.name);
      // A package folder found while walking is watched at its top level.
      lspWatchDir(s, child, LSP_WATCH_SHALLOW.has(e.name) ? 0 : depth - 1);
    }
  }, () => {});
}

function lspWatchEvent(s, dir, name, depth) {
  const w = s.watch;
  if (!w || LSP_WATCH_SKIP.has(name.split(path.sep)[0])) return;
  w.pending.set(path.join(dir, name), depth);
  clearTimeout(w.timer);
  // An install writes thousands of files; one batch after it settles.
  w.timer = setTimeout(() => lspWatchFlush(s), 300);
}

async function lspWatchFlush(s) {
  const w = s.watch;
  if (!w) return;
  const batch = [...w.pending];
  w.pending.clear();
  const changes = [];
  for (const [abs, parentDepth] of batch) {
    let st = null;
    try { st = statSync(abs); } catch {}
    // 1 Created, 2 Changed, 3 Deleted. A known folder or an existing file
    // seen before is a change; anything new is a creation.
    let type;
    if (!st) {
      type = 3;
      const gone = w.dirs.get(abs);
      if (gone) { gone.close(); w.dirs.delete(abs); }
    } else if (st.isDirectory()) {
      type = w.dirs.has(abs) ? 2 : 1;
      if (parentDepth > 0) lspWatchDir(s, abs, LSP_WATCH_SHALLOW.has(path.basename(abs)) ? 0 : parentDepth - 1);
    } else {
      type = Date.now() - st.birthtimeMs < 2000 ? 1 : 2;
    }
    changes.push({ uri: pathToFileURL(abs).href, type });
  }
  if (!changes.length || s.state === 'exited') return;
  lspLog(s, 'bridge', `didChangeWatchedFiles: ${changes.length} change(s), e.g. ${path.relative(s.folderAbs, fileURLToPath(changes[0].uri)) || '.'}`);
  lspSendServer(s, { jsonrpc: '2.0', method: 'workspace/didChangeWatchedFiles', params: { changes } });
  // A pull-only server (TypeScript 7) never says its results changed; ask
  // again once it has had time to reload what moved.
  if (s.pullDiagnostics) {
    clearTimeout(w.repull);
    w.repull = setTimeout(() => { for (const uri of s.openDocs()) lspSchedulePull(s, uri); }, 1500);
  }
}

function lspWatchStop(s) {
  const w = s.watch;
  if (!w) return;
  clearTimeout(w.timer);
  clearTimeout(w.repull);
  for (const watcher of w.dirs.values()) watcher.close();
  s.watch = null;
}

function lspWatchRegister(s, msg) {
  if (!s.watchRegs) s.watchRegs = new Map();
  let touched = false;
  if (msg.method === 'client/registerCapability') {
    for (const r of msg.params?.registrations ?? []) {
      if (r.method !== 'workspace/didChangeWatchedFiles') continue;
      s.watchRegs.set(r.id, r.registerOptions?.watchers ?? []);
      touched = true;
    }
  } else {
    // The spec misspells this field; accept both spellings.
    for (const r of msg.params?.unregisterations ?? msg.params?.unregistrations ?? []) {
      if (s.watchRegs.delete(r.id)) touched = true;
    }
  }
  if (!touched) return;
  lspLog(s, 'bridge', `file watching: ${s.watchRegs.size} registration(s)`);
  lspWatchStart(s);
}

// What the server asks of its client is answered here, because the stock
// browser client refuses every server request.
function lspAnswerServerRequest(s, msg) {
  let result = null;
  if (msg.method === 'client/registerCapability' || msg.method === 'client/unregisterCapability') {
    lspWatchRegister(s, msg);
  } else if (msg.method === 'workspace/configuration') {
    result = (msg.params?.items ?? []).map((it) => lspConfigSection(s.settings, it.section));
    lspLog(s, 'config', `${lspShort((msg.params?.items ?? []).map((it) => it.section ?? '(all)'), 200)} -> ${lspShort(result)}`);
  } else if (msg.method === 'workspace/workspaceFolders') {
    result = [{ uri: s.rootUri, name: path.basename(s.folderAbs) }];
  } else if (msg.method === 'workspace/diagnostic/refresh') {
    for (const uri of s.openDocs()) lspSchedulePull(s, uri);
  } else if (msg.method === 'window/workDoneProgress/create') {
    // Progress on these tokens is the bridge's to track, not the editor's.
    if (msg.params?.token !== undefined) s.progressTokens.add(String(msg.params.token));
  } else if (msg.method === 'window/showMessageRequest') {
    // The stock editor has no UI for it; dismissing is a valid answer.
    lspLog(s, 'message', `${msg.params?.message ?? ''} (choices: ${(msg.params?.actions ?? []).map((a) => a.title).join(', ') || 'none'}; dismissed)`);
  } else if (
    msg.method !== 'client/registerCapability' &&
    msg.method !== 'client/unregisterCapability' &&
    msg.method !== 'workspace/semanticTokens/refresh' &&
    msg.method !== 'workspace/inlayHint/refresh' &&
    msg.method !== 'workspace/codeLens/refresh'
  ) {
    // Anything else (workspace/applyEdit above all) is the editor's call.
    lspLog(s, 'bridge', `server asked ${msg.method} (id ${msg.id})${s.socket ? ', forwarded to the editor' : ', no editor attached'}`);
    if (s.socket) return lspForwardToBrowser(s, msg);
    return lspSendServer(s, { jsonrpc: '2.0', id: msg.id, ...lspFallbackReply(msg.method, 'no editor attached') });
  }
  lspSendServer(s, { jsonrpc: '2.0', id: msg.id, result });
}

// TypeScript 7 only answers textDocument/diagnostic; the stock client only
// renders publishDiagnostics. The bridge pulls after each edit settles.
function lspSchedulePull(s, uri) {
  if (!s.pullDiagnostics) return;
  clearTimeout(s.pullTimers.get(uri));
  s.pullTimers.set(uri, setTimeout(() => lspPull(s, uri, 1), 400));
}

function lspPull(s, uri, retries) {
  s.pullTimers.delete(uri);
  if (!s.openDocs().has(uri)) return;
  const id = `bridge-${++s.bridgeSeq}`;
  s.bridgePending.set(id, (msg) => {
    if (msg.error) {
      // ContentModified / ServerCancelled: the document moved on, ask again.
      if (retries > 0 && (msg.error.code === -32801 || msg.error.code === -32802)) {
        s.pullTimers.set(uri, setTimeout(() => lspPull(s, uri, retries - 1), 400));
      }
      return;
    }
    const r = msg.result;
    if (!r || r.kind !== 'full' || lspUriIgnored(s, uri)) return;
    lspSendBrowser(s, { jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: r.items ?? [] } });
  });
  lspSendServer(s, { jsonrpc: '2.0', id, method: 'textDocument/diagnostic', params: { textDocument: { uri } } });
}

function lspPushSettings(s, why) {
  if (!s.initResult || s.state !== 'running') return;
  lspLog(s, 'config', `push (${why}) workspace/didChangeConfiguration ${lspShort(s.settings)}`);
  lspSendServer(s, { jsonrpc: '2.0', method: 'workspace/didChangeConfiguration', params: { settings: s.settings } });
  if (why !== 'after initialized') void LSP_KINDS[s.kind].onSettings?.(s);
}

function lspFromServer(s, msg) {
  // Server → client request.
  if (msg.id !== undefined && msg.method) return lspAnswerServerRequest(s, msg);
  // Response.
  if (msg.id !== undefined) {
    const own = s.bridgePending.get(msg.id);
    if (own) {
      s.bridgePending.delete(msg.id);
      return own(msg);
    }
    const pending = s.browserPending.get(msg.id);
    s.browserPending.delete(msg.id);
    const method = pending?.method;
    if (method === 'initialize' && msg.result) {
      s.initResult = msg.result;
      // Only TypeScript 7 needs pulling. ty advertises diagnosticProvider
      // too but also pushes; pulling for it doubles every diagnostic in the
      // editor.
      s.pullDiagnostics = s.kind === 'tsgo' && !!msg.result.capabilities?.diagnosticProvider;
      s.state = 'running';
      lspLog(s, 'bridge', `initialized: ${msg.result.serverInfo?.name ?? s.kind} ${msg.result.serverInfo?.version ?? ''}`);
    } else if (method === 'initialize' && msg.error) {
      lspLog(s, 'bridge', `initialize failed: ${lspShort(msg.error)}`);
    }
    // An answer for a socket that has since gone (or one the bridge never
    // passed on) has nobody left to read it.
    if (!pending || pending.sock !== s.socket) return;
    if (LSP_LOCATION_METHODS.has(method) && msg.result) {
      msg = { ...msg, result: lspFilterLocations(s, method, msg.result) };
    }
    return lspSendBrowser(s, { ...msg, id: pending.id });
  }
  // Notification.
  if (msg.method === '$/progress') {
    const token = String(msg.params?.token);
    if (s.progressTokens.has(token)) {
      const v = msg.params?.value ?? {};
      if (v.kind === 'begin') {
        s.progress.set(token, { title: v.title, message: v.message, percentage: v.percentage });
        lspLog(s, 'progress', `begin ${v.title ?? ''} ${v.message ?? ''}`);
      } else if (v.kind === 'report') {
        const p = s.progress.get(token);
        if (p) Object.assign(p, v.message !== undefined ? { message: v.message } : {}, v.percentage !== undefined ? { percentage: v.percentage } : {});
      } else if (v.kind === 'end') {
        s.progress.delete(token);
        s.progressTokens.delete(token);
        lspLog(s, 'progress', `end ${v.message ?? ''}`);
      }
      return;
    }
  }
  if (msg.method === 'window/logMessage' || msg.method === 'window/showMessage') {
    lspLog(s, msg.method === 'window/logMessage' ? 'log' : 'message', msg.params?.message ?? '');
  }
  if (msg.method === 'textDocument/publishDiagnostics') {
    const uri = msg.params?.uri;
    if (lspUriIgnored(s, uri)) {
      // Closed and ignored again: a cached publish from while it was open
      // must not replay on the next open.
      if (!s.detachClosed.has(uri)) s.diagCache.delete(uri);
      return;
    }
    const empty = !msg.params?.diagnostics?.length;
    if (s.detachClosed.has(uri)) {
      s.detachClosed.delete(uri);
      if (empty) return;
    }
    if (empty) s.diagCache.delete(uri);
    else s.diagCache.set(uri, msg);
    msg = lspHeldBack(s, msg);
  }
  lspSendBrowser(s, msg);
}

function lspFromBrowser(s, sock, msg) {
  const m = msg.method;
  if (m === 'initialize' && msg.id !== undefined) {
    if (s.initResult) {
      // The server only accepts one initialize; later attaches reuse it.
      sock.swallowInitialized = true;
      return lspSendBrowser(s, { jsonrpc: '2.0', id: msg.id, result: s.initResult });
    }
    const params = { ...(msg.params ?? {}) };
    const caps = { ...(params.capabilities ?? {}) };
    caps.workspace = { ...(caps.workspace ?? {}), configuration: true, workspaceFolders: true, didChangeConfiguration: { dynamicRegistration: false },
      // The bridge watches the disk for the server; see lspWatchStart.
      didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true } };
    // The bridge, not the editor, consumes progress: it drives the status bar.
    caps.window = { ...(caps.window ?? {}), workDoneProgress: true };
    if (caps.textDocument) {
      caps.textDocument = { ...caps.textDocument };
      // Advertised pull support makes ty stop pushing.
      delete caps.textDocument.diagnostic;
    }
    params.capabilities = caps;
    params.workspaceFolders = [{ uri: s.rootUri, name: path.basename(s.folderAbs) }];
    if (!params.rootUri) params.rootUri = s.rootUri;
    const spec = LSP_KINDS[s.kind];
    if (spec.initOptions) params.initializationOptions = lspMergePatch(params.initializationOptions ?? {}, spec.initOptions(s.settings));
    if (spec.settingsAtInit && s.custom) params.initializationOptions = lspMergePatch(params.initializationOptions ?? {}, s.custom.settings);
    const id = lspServerId(sock, msg.id);
    s.browserPending.set(id, { sock, id: msg.id, method: m });
    s.initSent = true;
    return lspSendServer(s, { ...msg, id, params });
  }
  if (m === 'initialized' && sock.swallowInitialized) {
    sock.swallowInitialized = false;
    // A reattaching editor (page reload) gets every file's last diagnostics,
    // open or not, so the explorer and Problems panel come back populated.
    for (const cached of s.diagCache.values()) lspSendBrowser(s, lspHeldBack(s, cached));
    return;
  }
  // A closing editor must not take the shared server down with it.
  if (m === 'shutdown' && msg.id !== undefined) return lspSendBrowser(s, { jsonrpc: '2.0', id: msg.id, result: null });
  if (m === 'exit') return;
  // The editor's answer to a request the bridge forwarded.
  if (!m && msg.id !== undefined && s.forwarded.has(msg.id)) {
    clearTimeout(s.forwarded.get(msg.id).timer);
    s.forwarded.delete(msg.id);
  }
  const uri = msg.params?.textDocument?.uri;
  if (m === 'textDocument/didOpen' && uri) sock.docs.add(uri);
  if (m === 'textDocument/didClose' && uri) {
    sock.docs.delete(uri);
    clearTimeout(s.pullTimers.get(uri));
    s.pullTimers.delete(uri);
  }
  if (msg.id !== undefined && m) {
    if (LSP_LOCATION_METHODS.has(m)) lspRefreshIgnored(s);
    const id = lspServerId(sock, msg.id);
    s.browserPending.set(id, { sock, id: msg.id, method: m });
    msg = { ...msg, id };
  } else if (m === '$/cancelRequest' && msg.params?.id !== undefined) {
    // The editor cancels by its own id; the server knows the request by ours.
    const id = lspServerId(sock, msg.params.id);
    if (s.browserPending.has(id)) msg = { ...msg, params: { ...msg.params, id } };
  }
  lspSendServer(s, msg);
  if (m === 'textDocument/didOpen' && uri && s.diagCache.has(uri)) lspSendBrowser(s, lspHeldBack(s, s.diagCache.get(uri)));
  if (s.script && uri) {
    s.script.usedAt = Date.now();
    if (m === 'textDocument/didOpen' || m === 'textDocument/didClose') lspArmIdle(s);
  }
  if (m === 'initialized' && LSP_KINDS[s.kind].pushOnInit) lspPushSettings(s, 'after initialized');
  if (m === 'initialized') void LSP_KINDS[s.kind].onSettings?.(s);
  if ((m === 'textDocument/didOpen' || m === 'textDocument/didChange') && uri) lspSchedulePull(s, uri);
}

// The previous socket's documents are closed on the server so the next
// attach can open them again from a clean slate.
function lspDetach(s, sock, code, reason) {
  if (s.socket !== sock) return;
  for (const uri of sock.docs) {
    s.detachClosed.add(uri);
    lspSendServer(s, { jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri } } });
    clearTimeout(s.pullTimers.get(uri));
    s.pullTimers.delete(uri);
  }
  sock.docs.clear();
  // Its open requests are cancelled: nobody is left to read the answers. An
  // initialize stays, because its answer is what every later attach reuses.
  for (const [id, p] of s.browserPending) {
    if (p.sock !== sock || p.method === 'initialize') continue;
    s.browserPending.delete(id);
    lspSendServer(s, { jsonrpc: '2.0', method: '$/cancelRequest', params: { id } });
  }
  s.socket = null;
  lspFailForwarded(s, 'the editor detached');
  lspArmIdle(s);
  if (code && sock.ws.readyState === sock.ws.OPEN) sock.ws.close(code, reason);
}

// A server no editor is attached to stops after this long; autostart brings
// it back when a file it serves is opened again. 0 disables. The env var
// (minutes, fractions allowed) wins over the workspace's shared setting
// `idleStopMinutes`.
const LSP_IDLE_DEFAULT_MIN = 15;
function lspIdleMs(s) {
  const env = process.env.GH_MD_EDITOR_LSP_IDLE_MINUTES;
  const v = env != null && env !== '' ? Number(env) : s.sharedSettings?.idleStopMinutes;
  const min = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : LSP_IDLE_DEFAULT_MIN;
  return Math.round(min * 60000);
}

function lspArmIdle(s) {
  clearTimeout(s.idleTimer);
  s.idleTimer = null;
  // An open page keeps a socket to every server, so a script's server counts
  // as unused once none of its files is open.
  const inUse = () => s.socket && !(s.script && !s.openDocs().size);
  if (inUse() || s.stopRequested || s.state === 'exited' || s.state === 'stopping') return;
  const ms = lspIdleMs(s);
  if (!ms) return;
  s.idleTimer = setTimeout(() => {
    s.idleTimer = null;
    if (inUse() || s.stopRequested) return;
    lspLog(s, 'bridge', `${s.socket ? 'no file open' : 'no editor attached'} for ${Math.round(ms / 1000)} s, stopping (autostart brings it back)`);
    void lspStop(s);
  }, ms);
  s.idleTimer.unref?.();
}

async function lspStart(kind, folderAbs, allowDownload, workspaceAbs, scope = null) {
  const spec = LSP_KINDS[kind];
  const placed = await lspPlaced(folderAbs) ?? (kind === 'ty' ? null : await placedMirror(folderAbs, await effectiveSettings()));
  let resolved = await lspResolveLocal(spec, folderAbs, placed);
  if (!resolved) {
    if (spec.bundled) return { error: `${spec.bundled} is missing from this install of gh-md-editor; reinstall it` };
    if (!spec.download) {
      return {
        error: spec.install
          ? `${spec.bin} is not on PATH. Install it with: ${spec.install}`
          : `no local ${spec.bin} found and ${kind} has no download fallback`,
      };
    }
    const command = lspCommandLine(spec.download.bin, spec.download.args);
    if (!allowDownload) return { needsDownload: true, command };
    const runner = findOnPath(spec.download.bin);
    if (!runner) return { error: `${spec.download.bin} is not on PATH; cannot run: ${command}` };
    resolved = { cmd: runner, args: spec.download.args, via: spec.download.via };
  }
  // Exercises usually sit in a gitignored folder, which would hide all of it.
  const ignored = scope ? [] : await lspIgnoredFor(kind, folderAbs, workspaceAbs, placed);
  const stored = await lspLoadSettings(workspaceAbs);
  const script = scope ? await lspScriptState(scope) : null;
  const project = kind === 'ty' ? await projectTy(placed, script) : null;
  const settings = lspEffectiveSettings(kind, stored, folderAbs, ignored, script, project);
  // A toolchain chosen in the picker (gopls: the go binary) reaches the
  // server as environment, not settings.
  const pickedEnv = spec.spawnEnv ? await spec.spawnEnv({ shared: stored.shared }) : null;
  // The user's own arguments and variables; only their settings file is read.
  const custom = stored.custom.servers[kind] ?? null;
  const extraEnv = { ...pickedEnv, ...custom?.env };
  const args = [...resolved.args, ...(custom?.args ?? [])];
  // jdtls's index: note whose it is and mark it used, so the pruner can tell
  // a dir whose project is gone and order the rest by last use.
  if (spec.dataDirFor) {
    const dir = spec.dataDirFor(folderAbs);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'folder.txt'), folderAbs + '\n');
      const now = new Date();
      await fs.utimes(dir, now, now);
    } catch {}
  }
  // The one place a server's command line and environment are put together.
  // The user's arguments follow the built-in ones, which carry the transport.
  //
  // Its own process group, so npx/uvx and whatever they start die together;
  // on Linux also a parent-death signal, so it dies with this process even
  // when this process is SIGKILLed.
  const launch = pdeathsigWrap(resolved.cmd, args);
  const child = spawn(launch.cmd, launch.args, {
    cwd: folderAbs,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: { ...process.env, ...extraEnv },
  });
  const s = {
    id: `lsp${++lspSeq}`,
    kind,
    folderAbs,
    workspaceAbs,
    dataDir: spec.dataDirFor ? spec.dataDirFor(folderAbs) : null,
    rootUri: pathToFileURL(folderAbs).href,
    child,
    pid: child.pid,
    via: resolved.via,
    allowDownload: !!allowDownload,
    // Basename only: the entry goes to the browser, and a resolved binary's
    // full path would expose the host's home directory layout. A bundled
    // server's file is shown relative to this package for the same reason.
    command: lspCommandLine(path.basename(resolved.cmd), spec.bundled ? [spec.bundled, ...args.slice(1)] : args),
    custom,
    startedAt: new Date().toISOString(),
    state: 'starting',
    ignored,
    ignoredAt: Date.now(),
    ignoredRefresh: null,
    // The exercise kept outside its project that this server serves, or the
    // project's folder of them; null for any other server.
    placed,
    settings,
    // shared.schemas feeds what the JSON server is sent besides settings.
    sharedSettings: stored.shared,
    // Set on a server that serves one exercise or script; see lspScriptStart.
    script,
    initSent: false,
    initResult: null,
    pullDiagnostics: false,
    socket: null,
    browserPending: new Map(),
    bridgePending: new Map(),
    bridgeSeq: 0,
    pullTimers: new Map(),
    // Last diagnostics per URI, replayed when a reattaching editor reopens a
    // file: a server need not publish again for a reopened, unchanged file.
    diagCache: new Map(),
    // URIs the bridge closed on detach; the server's empty publish for them is
    // an artifact of the detach, not a fix, so it must not wipe the cache.
    detachClosed: new Set(),
    forwarded: new Map(),
    progressTokens: new Set(),
    progress: new Map(),
    stderrTail: '',
    log: '',
    stopRequested: false,
    groupGone: false,
    openDocs() { return this.socket?.docs ?? new Set(); },
  };
  lspLog(s, 'bridge', `start ${s.command} (via ${s.via}) in ${path.basename(folderAbs) || folderAbs}`);
  if (custom && Object.keys(custom.env).length) lspLog(s, 'bridge', `extra environment: ${Object.keys(custom.env).join(', ')}`);
  for (const p of stored.custom.problems) lspLog(s, 'config', p);
  if (extraEnv.GOROOT) lspLog(s, 'bridge', `go toolchain: GOROOT=${extraEnv.GOROOT}`);
  child.on('spawn', () => { if (s.state === 'starting') s.state = 'running'; });
  child.on('error', (e) => {
    const m = String(e?.message ?? e);
    s.stderrTail = (s.stderrTail + m).slice(-LSP_STDERR_TAIL);
    lspLog(s, 'bridge', `process error: ${m}`);
    s.state = 'exited';
  });
  child.stderr.on('data', (d) => {
    s.stderrTail = (s.stderrTail + d).slice(-LSP_STDERR_TAIL);
    lspLog(s, 'stderr', d);
  });
  child.stdin.on('error', () => {});
  let buf = Buffer.alloc(0);
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const sep = buf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const m = /Content-Length: *(\d+)/i.exec(buf.subarray(0, sep).toString('ascii'));
      if (!m) { buf = buf.subarray(sep + 4); continue; }
      const len = Number(m[1]);
      if (buf.length < sep + 4 + len) return;
      const body = buf.subarray(sep + 4, sep + 4 + len).toString('utf8');
      buf = buf.subarray(sep + 4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      try { lspFromServer(s, msg); } catch (e) { console.error('lsp bridge:', e); }
    }
  });
  child.on('exit', (code, signal) => {
    // Stragglers in the group (npx's child) go with the leader, once. After
    // this the group id may be reused, so nothing signals -pid again.
    try { process.kill(-s.pid, 'SIGKILL'); } catch {}
    s.groupGone = true;
    s.state = 'exited';
    clearTimeout(s.idleTimer);
    lspUnrecord(s.id);
    s.exitCode = code ?? (signal ? 128 : 0);
    s.progress.clear();
    lspLog(s, 'bridge', `exited with ${signal ?? `code ${code}`}${s.stopRequested ? ' (stopped)' : ''}`);
    for (const t of s.pullTimers.values()) clearTimeout(t);
    s.pullTimers.clear();
    lspWatchStop(s);
    lspFailForwarded(s, 'language server exited');
    if (s.socket) lspDetach(s, s.socket, 4001, 'language server exited');
    s.onExit?.();
  });
  lspServers.set(s.id, s);
  // Recorded so a later start can sweep it if this process is hard-killed.
  lspRecord(s.id, child.pid, kind);
  lspArmIdle(s);
  if (script) void lspScriptBuild(s);
  return { server: s };
}

function lspKillGroup(s, sig) {
  if (!s.groupGone) {
    try { process.kill(-s.pid, sig); } catch {}
  }
  if (s.child.exitCode === null && s.child.signalCode === null) {
    try { s.child.kill(sig); } catch {}
  }
}

// shutdown → exit → SIGTERM → SIGKILL, each step only if the last one did
// not end the process. Resolves once it is gone; until then the entry stays
// registered as 'stopping', so a start for the same kind and folder spawns a
// fresh process instead of handing back the dying one.
function lspStop(s) {
  if (s.stopping) return s.stopping;
  s.stopRequested = true;
  clearTimeout(s.idleTimer);
  s.stopping = new Promise((resolve) => {
    const done = () => {
      if (lspServers.get(s.id) === s) lspServers.delete(s.id);
      resolve();
    };
    if (s.socket) lspDetach(s, s.socket, 1000, 'stopped');
    if (s.state === 'exited' || s.child.exitCode !== null || s.child.signalCode !== null) {
      lspKillGroup(s, 'SIGKILL');
      return done();
    }
    s.state = 'stopping';
    lspLog(s, 'bridge', 'stop requested');
    const timers = [];
    s.onExit = () => {
      timers.forEach(clearTimeout);
      done();
    };
    if (s.initResult) {
      const id = `bridge-${++s.bridgeSeq}`;
      s.bridgePending.set(id, () => lspSendServer(s, { jsonrpc: '2.0', method: 'exit' }));
      lspSendServer(s, { jsonrpc: '2.0', id, method: 'shutdown' });
    }
    timers.push(setTimeout(() => lspKillGroup(s, 'SIGTERM'), 1500));
    timers.push(setTimeout(() => lspKillGroup(s, 'SIGKILL'), 4000));
    // SIGKILL ends it within moments; this only guards a process the kernel
    // will not reap, so the HTTP caller is never left hanging.
    timers.push(setTimeout(done, 8000));
  });
  return s.stopping;
}

// A command's stdout, or '' when it fails.
const commandOutput = (bin, args) => new Promise((resolve) => {
  execFile(bin, args, { encoding: 'utf8', maxBuffer: GIT_MAX }, (e, out) => resolve(e ? '' : out));
});

// Resident memory of the server and everything under it (npx → node → tsc).
async function lspRssTree(pids) {
  const wanted = new Set(pids);
  const out = new Map(pids.map((p) => [p, 0]));
  let rows = [];
  if (process.platform === 'linux') {
    const pageKB = await (lspRssTree.pageKB ??= commandOutput('getconf', ['PAGESIZE']).then((s) => Number(s) / 1024 || 4));
    let names = [];
    try { names = await fs.readdir('/proc'); } catch {}
    await Promise.all(names.filter((n) => /^\d+$/.test(n)).map(async (n) => {
      try {
        const st = await fs.readFile(`/proc/${n}/stat`, 'utf8');
        const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
        rows.push([Number(n), Number(f[1]), Number(f[21]) * pageKB]);
      } catch {}
    }));
  } else {
    rows = (await commandOutput('ps', ['-A', '-o', 'pid=,ppid=,rss='])).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  }
  const kids = new Map();
  const rss = new Map();
  for (const [p, pp, kb] of rows) {
    rss.set(p, kb);
    if (!kids.has(pp)) kids.set(pp, []);
    kids.get(pp).push(p);
  }
  for (const root of wanted) {
    let total = 0;
    const stack = [root];
    const seen = new Set();
    while (stack.length) {
      const p = stack.pop();
      if (seen.has(p)) continue;
      seen.add(p);
      total += rss.get(p) || 0;
      stack.push(...(kids.get(p) ?? []));
    }
    out.set(root, total);
  }
  return out;
}

async function apiLspList(res, params, { memory = true } = {}) {
  // A stopping server is already gone as far as the editor is concerned.
  // With ?workspace= only that workspace's servers: a window must never use
  // a server another workspace started, even one whose folder holds its files.
  const ws = params.has('workspace') ? lspWorkspaceAbs(params.get('workspace')) : null;
  const all = [...lspServers.values()].filter((s) => s.state !== 'stopping' && (!ws || s.workspaceAbs === ws));
  const live = all.filter((s) => s.state !== 'exited' && s.pid);
  const rss = memory && live.length ? await lspRssTree(live.map((s) => s.pid)) : new Map();
  const custom = customServers(await readUserSettings(), LSP_KINDS, lspMergeFile);
  if (memory) for (const s of all) s.rssMB = s.state === 'exited' ? null : Math.round((rss.get(s.pid) ?? 0) / 102.4) / 10;
  const settings = await effectiveSettings();
  return sendJson(res, 200, {
    servers: all.map((s) => ({ ...lspEntry(s), custom: customView(s.custom, custom.servers[s.kind]) })),
    customProblems: custom.problems,
    kinds: lspKindsPublic(),
    // Files of exercises kept here are the user's own, not library files.
    exerciseHome: homeFolder(settings)?.split(path.sep).join('/') ?? null,
    // Which Python files the editor should ask a server of their own for, and
    // why one may have none: no ty opt-in anywhere (`consent`), or the user
    // stopped that folder's server (`stopped`, folders as the editor names
    // them). A file there is then served by the workspace's ty, if any, which
    // has no exercise environment.
    scripts: {
      mode: settings['python.scriptEnvironments'],
      exercises: settings['exercises.enabled'] === true,
      consent: !!(await lspScriptConsent(ws ?? ROOT)),
      stopped: [...lspScriptStopped].map((k) => k.split('\0')).filter(([w]) => !ws || w === ws).map(([, f]) => toClientPath(f)),
    },
  });
}

async function lspReadJson(req, res) {
  try {
    const body = JSON.parse(String(await readBody(req)) || '{}');
    if (!isPlainObj(body)) throw new Error();
    return body;
  } catch {
    sendJson(res, 400, { error: 'invalid JSON body' });
    return null;
  }
}

// The workspace a request names (the browser's ?folder=), as an absolute
// path; the served root when it names none.
function lspWorkspaceAbs(ws) {
  return resolveSafe(typeof ws === 'string' && ws ? ws : '.');
}

// Whether a file opened in the editor may get a server at all. A file reached
// by an absolute path outside the served root (a library in the uv cache or
// site-packages, opened from go to definition) gets none: a server started
// for it would be rooted somewhere the user never pointed the editor at. A
// workspace anchored outside the root still serves its own files, and an
// exercise kept outside its project (`placed`) is the user's own file anywhere.
function lspServable(fileAbs, workspaceAbs, placed) {
  if (insideRoot(fileAbs) || placed) return true;
  return !!workspaceAbs && workspaceAbs !== ROOT && fileAbs.startsWith(workspaceAbs + path.sep);
}

const lspPlaced = async (abs) => placedExercise(abs, await effectiveSettings(), insideRoot);

const lspStarting = new Map(); // `${kind}\0${folderAbs}\0${workspaceAbs}` -> lspStart promise

// Starts or reuses one server. Resolves to {server} | {needsDownload, command}
// | {error, code}.
async function lspEnsure(kind, folderAbs, allowDownload, workspaceAbs, scope = null) {
  for (const s of lspServers.values()) {
    // Each workspace runs its own: settings, interpreter and autostart are per
    // workspace, so a server from another one would answer with its view.
    if (s.kind !== kind || s.folderAbs !== folderAbs || s.workspaceAbs !== workspaceAbs) continue;
    if (s.state === 'stopping') continue;
    if (s.state !== 'exited') return { server: s };
    lspServers.delete(s.id);
  }
  // Claim kind+folder in the same tick as the check above: lspStart awaits
  // before it registers the server, and a second POST landing in that gap
  // would otherwise spawn a duplicate. It shares the first start instead.
  const key = `${kind}\0${folderAbs}\0${workspaceAbs}`;
  let pending = lspStarting.get(key);
  if (!pending) {
    pending = lspStart(kind, folderAbs, allowDownload, workspaceAbs, scope);
    lspStarting.set(key, pending);
    pending.finally(() => lspStarting.delete(key)).catch(() => {});
  }
  try {
    return await pending;
  } catch (e) {
    return { error: `failed to start ${kind}: ${String(e?.message ?? e)}` };
  }
}

// --- Python scripts with an environment of their own ---------------------------
// A file in an exercise folder, or a script with a PEP 723 header when the user
// asked for those, gets its own ty server: rooted at its folder, with the
// environment uv builds for it. So imports resolve the same whichever workspace
// is open. The policy and the uv calls live in lsp-scripts.mjs.

// How long a start waits for uv. A built environment answers well within it,
// so the server starts right; a first build goes on in the background.
const LSP_SCRIPT_WAIT_MS = 1500;
// workspace + folder of script servers the user stopped: opening a file must
// not bring them back, only starting one by hand does.
const lspScriptStopped = new Set();
const lspScriptKey = (workspaceAbs, folderAbs) => `${workspaceAbs}\0${folderAbs}`;

async function lspScriptEntrypoint(exAbs) {
  const entry = await entryFile(exAbs);
  return entry && /\.py$/i.test(entry) ? entry : null;
}

// The scope of a file that gets a server of its own, else null.
async function lspScriptScope(fileAbs) {
  if (!/\.pyi?$/i.test(fileAbs)) return null;
  const settings = await effectiveSettings();
  if (settings['python.scriptEnvironments'] === 'off') return null;
  const scope = await scriptScope(fileAbs, lspScriptEntrypoint);
  return scopeAllowed(scope, settings) ? scope : null;
}

async function lspScriptState(scope) {
  const script = { scope, name: scope.script ? path.basename(scope.script) : '', state: 'none', python: null, error: null, usedAt: Date.now() };
  if (!scope.metadata) return script;
  script.state = 'building';
  const built = scriptEnvironment(scope, findOnPath('uv'));
  const quick = await Promise.race([built, new Promise((r) => setTimeout(r, LSP_SCRIPT_WAIT_MS, null))]);
  return quick ? Object.assign(script, lspScriptResult(quick)) : script;
}

function lspScriptResult(built) {
  return { python: built.python ?? null, error: built.error ?? null, state: built.python ? 'ready' : 'failed' };
}

// Follows the environment to its end and hands the result to the server.
async function lspScriptBuild(s) {
  const { scope, python } = s.script;
  if (!scope.metadata) return;
  const built = lspScriptResult(await scriptEnvironment(scope, findOnPath('uv')));
  // A newer header took over, or the server is gone or was told to go.
  if (s.script.scope !== scope || s.stopRequested || s.state === 'exited') return;
  Object.assign(s.script, built);
  lspLog(s, 'bridge', built.error ?? `using the environment uv built for ${s.script.name}`);
  // ty reads the environment once, at start, and ignores a later settings push,
  // so it is replaced. The new one starts first and the old one keeps
  // answering until then, so a click right after the install never lands in a
  // gap with no server at all.
  if (built.python && built.python !== python) {
    let r;
    try {
      r = await lspStart(s.kind, s.folderAbs, s.allowDownload, s.workspaceAbs, scope);
    } catch (e) {
      r = { error: String(e?.message ?? e) };
    }
    if (!r.server) {
      lspLog(s, 'bridge', `could not start a server with the new environment, keeping this one: ${r.error ?? `needs download: ${r.command}`}`);
      return;
    }
    // Told to go, or a newer header took over, while the new one started.
    if (s.script.scope !== scope || s.stopRequested || s.state === 'exited') {
      void lspStop(r.server);
      return;
    }
    lspLog(r.server, 'bridge', `replaces ${s.id}, which started before the packages were installed`);
    void lspStop(s);
    // The editor would otherwise only notice on its next retry, seconds later.
    broadcastEvent({ t: 'lsp', reason: 'replaced', id: r.server.id, replaces: s.id });
    return;
  }
  // No environment: what was held back is all there is to say.
  if (built.error) for (const msg of s.diagCache.values()) lspSendBrowser(s, msg);
}

function lspHeldBack(s, msg) {
  if (s.script?.state !== 'building') return msg;
  return { ...msg, params: { ...msg.params, diagnostics: withoutImportErrors(msg.params?.diagnostics ?? []) } };
}

// Language servers are opt-in. Having turned ty on once, in this workspace or
// any other, is the opt-in for exercises too: they belong to no workspace.
async function lspScriptConsent(workspaceAbs) {
  const ty = (settings) => settings.autoStart?.find((a) => a?.kind === 'ty');
  const own = ty(await lspReadSettings(workspaceAbs));
  if (own) return own;
  const dir = path.join(LSP_CONFIG_HOME, 'workspaces');
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!name.endsWith('.json')) continue;
    try {
      const other = ty(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')));
      if (other) return other;
    } catch { /* not readable: no opt-in there */ }
  }
  return null;
}

async function lspScriptStart(scope, workspaceAbs, allowDownload) {
  const r = await lspEnsure('ty', scope.folder, allowDownload, workspaceAbs, scope);
  if (!r.server) return r;
  if (r.server.script) r.server.script.usedAt = Date.now();
  const live = [...lspServers.values()].filter((s) => s.script && s.state !== 'exited' && s.state !== 'stopping');
  const stop = scriptServersToStop(live, r.server);
  for (const s of stop) {
    lspLog(s, 'bridge', 'stopped to make room for another script; opening its file starts it again');
    void lspStop(s);
  }
  const left = live.length - stop.length;
  if (left > SCRIPT_SERVERS_MAX && r.server.script && r.server.script.overCap !== left) {
    // Logged once per count, not on every file switch.
    r.server.script.overCap = left;
    lspLog(r.server, 'bridge', `${left} script servers are running, over the usual ${SCRIPT_SERVERS_MAX}: each has a file open, so none is stopped`);
  }
  return r;
}

// A saved file may have changed a script's header, or the settings may no
// longer allow script servers.
async function lspScriptFileSaved(abs) {
  const isSettings = abs === settingsFile();
  if (!isSettings && !/\.py$/i.test(abs)) return;
  for (const s of lspServers.values()) {
    if (!s.script || s.state === 'exited' || s.state === 'stopping') continue;
    if (isSettings) {
      if (!scopeAllowed(s.script.scope, await effectiveSettings())) void lspStop(s);
      continue;
    }
    if (!abs.startsWith(s.folderAbs + path.sep)) continue;
    const scope = await scriptScope(abs, lspScriptEntrypoint);
    if (!scope || scope.folder !== s.folderAbs || scope.metadata === s.script.scope.metadata) continue;
    // uv updates the environment in place, so the old path says nothing.
    Object.assign(s.script, { scope, name: scope.script ? path.basename(scope.script) : '', python: null, error: null, state: scope.metadata ? 'building' : 'none' });
    void lspScriptBuild(s);
  }
}

// `exercises` marks the one entry that stands for every exercise: it is the
// opt-in for their own servers, never a folder to start a plain server in.
function lspRemember(workspaceAbs, kind, folderAbs, allowDownload, exercises = false) {
  return lspUpdateSettings(workspaceAbs, (cur) => {
    const rest = cur.autoStart.filter((a) => !(a.kind === kind && a.folder === folderAbs));
    cur.autoStart = [...rest, { kind, folder: folderAbs, allowDownload: !!allowDownload, ...(exercises ? { exercises: true } : {}) }];
    return cur;
  });
}

// Entries remembered before the mark existed are told apart by their folder:
// ty at teaching-exercises/ itself was only ever remembered for an exercise.
function lspExercisesEntry(a) {
  return a.exercises === true || (a.kind === 'ty' && path.basename(a.folder) === 'teaching-exercises');
}

function lspForget(workspaceAbs, kind, folderAbs) {
  return lspUpdateSettings(workspaceAbs, (cur) => {
    cur.autoStart = cur.autoStart.filter((a) => !(a.kind === kind && a.folder === folderAbs));
    return cur;
  });
}

async function apiLspStart(req, res) {
  const signal = requestSignal(req, res);
  const body = await lspReadJson(req, res);
  if (!body) return;
  const kind = String(body.kind ?? '');
  if (!Object.hasOwn(LSP_KINDS, kind)) return sendJson(res, 400, { error: `unknown kind: ${kind}; expected one of ${Object.keys(LSP_KINDS).join(', ')}` });
  const rel = typeof body.folder === 'string' && body.folder ? body.folder : '.';
  const folderAbs = resolveSafe(rel);
  if (!folderAbs) return sendJson(res, 400, { error: `path is outside the served root: ${rel}` });
  try {
    if (!(await fs.stat(folderAbs)).isDirectory()) throw new Error();
  } catch {
    return sendJson(res, 404, { error: `no such folder: ${rel}` });
  }
  const workspaceAbs = lspWorkspaceAbs(body.workspace);
  if (!workspaceAbs) return sendJson(res, 400, { error: `workspace is outside the served root: ${body.workspace}` });
  const before = new Set(lspServers.keys());
  // Starting ty on an exercise folder starts that exercise's own server.
  const isExercise = kind === 'ty' && exerciseDirOf(folderAbs) === folderAbs;
  const scope = isExercise ? await lspScriptScope(path.join(folderAbs, 'ex.py')) : null;
  if (scope) lspScriptStopped.delete(lspScriptKey(workspaceAbs, folderAbs));
  const r = scope ? await lspScriptStart(scope, workspaceAbs, !!body.allowDownload) : await lspEnsure(kind, folderAbs, !!body.allowDownload, workspaceAbs);
  // Cancelled while starting: stop only what this request started, never a
  // server that was already running and merely shared.
  if (signal.aborted) {
    if (r.server && !before.has(r.server.id)) await lspStop(r.server);
    return;
  }
  if (r.needsDownload) return sendJson(res, 409, { needsDownload: true, command: r.command });
  if (r.error) return sendJson(res, 500, { error: r.error });
  // Remembered only when the caller says which workspace it is in, so a bare
  // API call never turns into a server that starts on its own later.
  if (typeof body.workspace === 'string') {
    try {
      // One entry for all exercises, not one per exercise ever opened.
      const remembered = scope ? path.dirname(path.dirname(folderAbs)) : await rememberedFolder(r.server.placed, LSP_KINDS[kind], folderAbs, workspaceAbs, ROOT);
      await lspRemember(workspaceAbs, kind, remembered, r.server.allowDownload || r.server.via === 'npx' || r.server.via === 'uvx', !!scope);
    } catch (e) {
      lspLog(r.server, 'bridge', `could not remember this server for the workspace: ${e.message}`);
    }
  }
  return sendJson(res, 200, lspEntry(r.server));
}

// Cancel contract for every long route: the browser cancels by aborting its
// fetch, which closes the connection. The signal fires on that close, and
// only if the response had not finished, so a normal reply never trips it.
// It listens on res, not req: req 'close' fires as soon as the body is read,
// so a signal tied to it would abort every POST mid-route.
// Routes check signal.aborted after each await, or hand it to child work.
function requestSignal(req, res) {
  const ctl = new AbortController();
  const onClose = () => { if (!res.writableEnded) ctl.abort(); };
  // res, not req: req's close also fires once its body has been read.
  res.on('close', onClose);
  return ctl.signal;
}

async function apiLspStop(res, params) {
  const s = lspServers.get(params.get('id') ?? '');
  if (!s) return sendJson(res, 404, { error: 'no such language server' });
  if (s.script) lspScriptStopped.add(lspScriptKey(s.workspaceAbs, s.folderAbs));
  await lspStop(s);
  if (params.get('forget') === '1') {
    try {
      await lspForget(s.workspaceAbs, s.kind, s.folderAbs);
      if (s.placed && !s.script) await lspForget(s.workspaceAbs, s.kind, await rememberedFolder(s.placed, LSP_KINDS[s.kind], s.folderAbs, s.workspaceAbs, ROOT));
    } catch {}
  }
  res.writeHead(204);
  return res.end();
}

// Data dirs a live server is using; never pruned or cleared.
function lspDataDirsInUse() {
  const set = new Set();
  for (const s of lspServers.values()) if (s.dataDir && s.state !== 'exited') set.add(s.dataDir);
  return set;
}

// Paths go to the browser with the home directory folded to ~.
function lspTildify(p) {
  const h = os.homedir();
  return p === h || p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
}

async function apiLspCaches(res) {
  const rows = await jdtlsDirs(lspDataDirsInUse());
  const shared = await Promise.all(sharedCaches().map(async (c) => ({ name: c.name, path: lspTildify(c.dir), bytes: await duBytes(c.dir), note: c.note })));
  return sendJson(res, 200, {
    owned: rows.map((r) => ({
      kind: 'jdtls', id: r.id, path: lspTildify(r.dir), folder: r.folder ? lspTildify(r.folder) : null,
      folderExists: r.folderExists, bytes: r.bytes, lastUsed: new Date(r.lastUsed).toISOString(), inUse: r.inUse,
    })),
    shared,
    servers: [...lspServers.values()].filter((s) => s.state !== 'exited').length,
    policy: { jdtlsMaxAgeDays: 30, jdtlsCapBytes: 2 * 1024 ** 3, idleStopMinutes: lspIdleMs({ sharedSettings: {} }) / 60000 },
  });
}

// ?id=<jdtls dir name> clears one; ?unused=1 clears every one not in use;
// ?prune=1 runs the startup prune (gone, stale, over the cap). Nothing in the
// shared npm or uv caches is ever deleted.
async function apiLspCachesDelete(res, params) {
  const inUse = lspDataDirsInUse();
  const id = params.get('id');
  if (id) {
    if (!/^[0-9a-f]{16}$/.test(id)) return sendJson(res, 400, { error: 'not a cache id' });
    const dir = path.join(jdtlsRoot(), id);
    if (inUse.has(dir)) return sendJson(res, 409, { error: 'a running language server is using it' });
    try { statSync(dir); } catch { return sendJson(res, 404, { error: 'no such cache' }); }
    await fs.rm(dir, { recursive: true, force: true });
    return sendJson(res, 200, { removed: [{ id, why: 'cleared' }] });
  }
  if (params.get('unused') === '1' || params.get('prune') === '1') {
    const removed = await lspPruneCaches({ inUse, all: params.get('unused') === '1', log: (m) => console.log(m) });
    return sendJson(res, 200, { removed });
  }
  return sendJson(res, 400, { error: 'give id=, unused=1 or prune=1' });
}

async function apiLspStopAll(res) {
  const all = [...lspServers.values()].filter((s) => s.state !== 'exited');
  for (const s of all) if (s.script) lspScriptStopped.add(lspScriptKey(s.workspaceAbs, s.folderAbs));
  await Promise.all(all.map((s) => lspStop(s)));
  return sendJson(res, 200, { stopped: all.length });
}

async function apiLspRestart(req, res) {
  const body = await lspReadJson(req, res);
  if (!body) return;
  const s = lspServers.get(String(body.id ?? ''));
  if (!s) return sendJson(res, 404, { error: 'no such language server' });
  await lspStop(s);
  if (s.script) forgetFailedBuild(s.script.scope);
  // It ran before, so whatever it ran with (a download included) is agreed to.
  const r = await lspEnsure(s.kind, s.folderAbs, s.allowDownload || s.via === 'npx' || s.via === 'uvx', s.workspaceAbs, s.script?.scope);
  if (r.needsDownload) return sendJson(res, 409, { needsDownload: true, command: r.command });
  if (r.error) return sendJson(res, 500, { error: r.error });
  lspLog(r.server, 'bridge', `restarted (replaces ${s.id})`);
  return sendJson(res, 200, lspEntry(r.server));
}

// Opening a file starts the servers remembered for this workspace that serve
// it: the folder holds the file and the kind knows its language.
async function apiLspAutostart(req, res) {
  const body = await lspReadJson(req, res);
  if (!body) return;
  const workspaceAbs = lspWorkspaceAbs(body.workspace);
  const fileAbs = typeof body.path === 'string' && body.path ? resolveSafe(body.path) : null;
  if (!workspaceAbs || !fileAbs) return sendJson(res, 400, { error: 'workspace and path are required' });
  const placed = await lspPlaced(fileAbs);
  if (!lspServable(fileAbs, workspaceAbs, placed)) return sendJson(res, 200, { started: [], errors: [] });
  const settings = await lspReadSettings(workspaceAbs);
  const started = [];
  const errors = [];
  const scope = await lspScriptScope(fileAbs);
  if (scope) {
    const key = lspScriptKey(workspaceAbs, scope.folder);
    const consent = lspScriptStopped.has(key) ? null : await lspScriptConsent(workspaceAbs);
    if (consent) {
      const r = await lspScriptStart(scope, workspaceAbs, !!consent.allowDownload);
      if (r.server) started.push(lspEntry(r.server));
      else errors.push({ kind: 'ty', error: r.error ?? `needs download: ${r.command}` });
    }
  }
  for (const a of settings.autoStart) {
    if (!Object.hasOwn(LSP_KINDS, a.kind)) continue;
    // The file has its own server, or just lost it to the user's stop.
    if (scope && a.kind === 'ty') continue;
    // Exercises get their own servers, above; a file there with none (a
    // topic-level script, or exercises turned off) must not get a plain ty
    // rooted at teaching-exercises/ instead.
    if (lspExercisesEntry(a)) continue;
    const spec = LSP_KINDS[a.kind];
    if (!lspLanguageIdFor(spec, fileAbs)) continue;
    const folder = placed ? startFolder(placed, a.kind, a.folder, fileAbs)
      : fileAbs === a.folder || fileAbs.startsWith(a.folder + path.sep) ? a.folder : null;
    if (!folder) continue;
    try {
      if (!(await fs.stat(folder)).isDirectory()) continue;
    } catch {
      continue;
    }
    const r = await lspEnsure(a.kind, folder, !!a.allowDownload, workspaceAbs);
    if (r.server) started.push(lspEntry(r.server));
    else errors.push({ kind: a.kind, error: r.error ?? (r.needsDownload ? `needs download: ${r.command}` : 'unknown') });
  }
  return sendJson(res, 200, { started, errors });
}

// The servers worth offering for a file nothing serves yet: every kind that
// serves it except the explicit-only ones, and a marker kind only inside its
// marker's folder (the folder it should start in). `available` is false only
// for a never-downloaded server missing from PATH; `install` then says how.
async function apiLspOffer(res, rel, ws) {
  const fileAbs = typeof rel === 'string' && rel ? resolveSafe(rel) : null;
  if (!fileAbs) return sendJson(res, 400, { error: 'path is required' });
  // A server without a marker starts in the workspace the file is opened
  // from, not the served root, so it never reaches into sibling projects.
  const wsAbs = lspWorkspaceAbs(ws);
  const placed = await lspPlaced(fileAbs);
  if (!lspServable(fileAbs, wsAbs, placed)) return sendJson(res, 200, { offers: [] });
  const home = wsAbs && (fileAbs === wsAbs || fileAbs.startsWith(wsAbs + path.sep)) ? wsAbs : ROOT;
  const scope = await lspScriptScope(fileAbs);
  const offers = [];
  for (const [kind, spec] of Object.entries(LSP_KINDS)) {
    if (spec.explicitOnly || !lspLanguageIdFor(spec, fileAbs)) continue;
    let folderAbs = kind === 'ty' && scope?.exercise ? scope.folder : home;
    if (placed) {
      folderAbs = await offerFolder(placed, kind, spec, fileAbs);
      if (!folderAbs) continue;
    } else if (spec.marker) {
      folderAbs = null;
      for (let dir = path.dirname(fileAbs); dir === ROOT || dir.startsWith(ROOT + path.sep); dir = path.dirname(dir)) {
        try {
          await fs.access(path.join(dir, spec.marker));
          folderAbs = dir;
          break;
        } catch {}
        if (dir === ROOT) break;
      }
      if (!folderAbs) continue;
    }
    // A downloadable server is always available; only the others need looking up.
    const local = spec.download ? null : await lspResolveLocal(spec, folderAbs, placed);
    offers.push({
      kind,
      label: spec.label,
      // Absolute outside the root: the start route refuses a `../` path.
      folder: folderAbs === ROOT ? '' : toClientPath(folderAbs).split(path.sep).join('/'),
      available: !!(local || spec.download),
      install: spec.install ?? null,
    });
  }
  return sendJson(res, 200, { offers });
}

async function apiLspLog(res, id) {
  const s = lspServers.get(id ?? '');
  if (!s) return sendJson(res, 404, { error: 'no such language server' });
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  return res.end(s.log);
}

async function lspSettingsView(workspaceAbs) {
  const settings = await lspLoadSettings(workspaceAbs);
  const effective = {};
  for (const kind of Object.keys(LSP_KINDS)) {
    const live = [...lspServers.values()].find((s) => s.kind === kind && !s.script && s.workspaceAbs === workspaceAbs && s.state !== 'exited');
    effective[kind] = live ? live.settings : lspEffectiveSettings(kind, settings, workspaceAbs, []);
  }
  return {
    workspace: toClientPath(workspaceAbs),
    file: lspSettingsFile(workspaceAbs),
    autoStart: settings.autoStart.map((a) => ({ ...a, folder: toClientPath(a.folder) })),
    shared: settings.shared,
    servers: settings.servers,
    effective,
  };
}

// The SchemaStore catalog for the schema picker, from the same cache the JSON
// server's associations come from.
async function apiSchemaCatalog(res) {
  try {
    return sendJson(res, 200, await lspSchemaCatalog());
  } catch (e) {
    return sendJson(res, 502, { error: e.message });
  }
}

async function apiSchemaResolve(res, params) {
  const workspaceAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  try {
    return sendJson(res, 200, await lspResolveSchemaRef(params.get('ref'), workspaceAbs));
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
}

async function apiLspSettingsGet(res, params) {
  const workspaceAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  return sendJson(res, 200, await lspSettingsView(workspaceAbs));
}

async function apiLspSettingsPatch(req, res) {
  const body = await lspReadJson(req, res);
  if (!body) return;
  if (!isPlainObj(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });
  // A typo such as `server` for `servers` would otherwise save nothing and still answer 200.
  const unknown = Object.keys(body).filter((k) => !['workspace', 'shared', 'servers', 'autoStart'].includes(k));
  if (unknown.length) return sendJson(res, 400, { error: `unknown field: ${unknown.join(', ')}` });
  const workspaceAbs = lspWorkspaceAbs(body.workspace);
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  if (body.servers !== undefined && body.servers !== null) {
    if (!isPlainObj(body.servers)) return sendJson(res, 400, { error: 'servers must be an object keyed by server kind' });
    const bad = Object.keys(body.servers).filter((k) => !Object.hasOwn(LSP_KINDS, k));
    if (bad.length) return sendJson(res, 400, { error: `unknown kind: ${bad.join(', ')}` });
  }
  if (body.shared !== undefined && body.shared !== null && !isPlainObj(body.shared)) return sendJson(res, 400, { error: 'shared must be an object' });
  let autoStart;
  if (body.autoStart !== undefined) {
    if (!Array.isArray(body.autoStart)) return sendJson(res, 400, { error: 'autoStart must be an array' });
    autoStart = [];
    for (const a of body.autoStart) {
      if (!a || !Object.hasOwn(LSP_KINDS, a.kind)) return sendJson(res, 400, { error: `unknown kind in autoStart: ${a?.kind}` });
      const folderAbs = resolveSafe(typeof a.folder === 'string' && a.folder ? a.folder : '.');
      if (!folderAbs) return sendJson(res, 400, { error: `autoStart folder is outside the served root: ${a.folder}` });
      autoStart.push({ kind: a.kind, folder: folderAbs, allowDownload: !!a.allowDownload, ...(a.exercises === true ? { exercises: true } : {}) });
    }
  }
  try {
    await lspUpdateSettings(workspaceAbs, (cur) => {
      if (body.shared !== undefined) cur.shared = body.shared === null ? {} : lspMergePatch(cur.shared, body.shared);
      if (body.servers !== undefined) cur.servers = body.servers === null ? {} : lspMergePatch(cur.servers, body.servers);
      if (autoStart) cur.autoStart = autoStart;
      return cur;
    });
  } catch (e) {
    return sendJson(res, 500, { error: `could not save settings: ${e.message}` });
  }
  await lspApplySettings(workspaceAbs);
  return sendJson(res, 200, await lspSettingsView(workspaceAbs));
}

// A settings.json was written: its servers get the new tree. A user file
// touches every workspace, a .vscode/settings.json only its own folder.
function lspSettingsFileSaved(abs) {
  const isUser = abs === userSettingsFile() || vscodeUserSettingsFiles().includes(abs);
  const isWs = path.basename(abs) === 'settings.json' && path.basename(path.dirname(abs)) === '.vscode';
  if (!isUser && !isWs) return;
  const wsAbs = isWs ? path.dirname(path.dirname(abs)) : null;
  const workspaces = new Set([...lspServers.values()].map((s) => s.workspaceAbs).filter((w) => !wsAbs || w === wsAbs));
  for (const w of workspaces) void lspApplySettings(w).catch((e) => console.error(`language server settings: ${e.message}`));
}

// Every live server of this workspace gets the new tree: pushed for those
// that read the push (JSON), and a nudge to pull again for the rest.
async function lspApplySettings(workspaceAbs) {
  const settings = await lspLoadSettings(workspaceAbs);
  for (const s of lspServers.values()) {
    if (s.workspaceAbs !== workspaceAbs || s.state === 'exited' || s.state === 'stopping') continue;
    s.settings = lspEffectiveSettings(s.kind, settings, s.folderAbs, s.ignored, s.script, s.kind === 'ty' ? await projectTy(s.placed, s.script) : null);
    s.sharedSettings = settings.shared;
    lspPushSettings(s, 'settings changed');
  }
}

// --- Python interpreter picker -------------------------------------------------
//   GET  /api/python/interpreters?workspace=  → {selected, current, auto,
//        candidates:[{path, display, version, name, kind, label}], warning}
//   POST /api/python/interpreter {workspace, path|null} → same view; saves the
//        absolute path in shared.python.interpreter and pushes it live.
// Discovery is file checks only. The one process it runs is `<python>
// --version` with a short timeout, for interpreters with no version on disk.

const PY_BIN = process.platform === 'win32' ? ['Scripts/python.exe'] : ['bin/python', 'bin/python3'];

async function pyIsFile(p) {
  try { return (await fs.stat(p)).isFile(); } catch { return false; }
}

// A venv folder → its interpreter, or null when it holds none.
async function pyVenvInterpreter(dir) {
  for (const b of PY_BIN) {
    const p = path.join(dir, b);
    if (await pyIsFile(p)) return p;
  }
  return null;
}

async function pyVenvVersion(dir) {
  try {
    const cfg = await fs.readFile(path.join(dir, 'pyvenv.cfg'), 'utf8');
    const m = cfg.match(/^\s*(?:version_info|version)\s*=\s*([0-9][^\s]*)/m);
    return m ? m[1] : '';
  } catch { return ''; }
}

async function pyListDirs(dir) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => path.join(dir, d.name));
  } catch { return []; }
}

function pyRunVersion(bin) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let p;
    try {
      p = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { return finish(''); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } finish(''); }, 1500);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(t); finish(''); });
    p.on('close', () => { clearTimeout(t); finish((out.match(/Python\s+([0-9][^\s]*)/) ?? [])[1] ?? ''); });
  });
}

function pyDisplay(abs, workspaceAbs) {
  if (abs.startsWith(workspaceAbs + path.sep)) return './' + path.relative(workspaceAbs, abs).split(path.sep).join('/');
  const home = os.homedir();
  if (home && abs.startsWith(home + path.sep)) return '~/' + path.relative(home, abs).split(path.sep).join('/');
  return abs;
}

function pyLabel(c) {
  const v = c.version || 'Python';
  return c.name ? `${v} ('${c.name}': ${c.kind})` : `${v} (${c.kind})`;
}

// Workspace venvs first, then globals; the same order VS Code ranks them in.
async function pyCandidates(workspaceAbs) {
  const home = os.homedir();
  const env = process.env;
  const found = []; // {path, version, name, kind}
  const addVenv = async (dir, kind, name) => {
    const bin = await pyVenvInterpreter(dir);
    if (bin) found.push({ path: bin, version: await pyVenvVersion(dir), name: name ?? path.basename(dir), kind });
  };

  // Workspace: any folder with pyvenv.cfg at the top, plus .venv/venv one level down.
  const skip = new Set(['node_modules', '.git']);
  for (const d of await pyListDirs(workspaceAbs)) {
    if (skip.has(path.basename(d))) continue;
    if (await pyIsFile(path.join(d, 'pyvenv.cfg'))) { await addVenv(d, 'venv', path.basename(d)); continue; }
    for (const sub of ['.venv', 'venv']) {
      const inner = path.join(d, sub);
      if (await pyIsFile(path.join(inner, 'pyvenv.cfg'))) await addVenv(inner, 'venv', path.relative(workspaceAbs, inner).split(path.sep).join('/'));
    }
  }
  if (env.VIRTUAL_ENV) await addVenv(env.VIRTUAL_ENV, 'venv');
  if (env.UV_PROJECT_ENVIRONMENT) await addVenv(path.resolve(workspaceAbs, env.UV_PROJECT_ENVIRONMENT), 'uv');

  if (home) {
    for (const d of await pyListDirs(path.join(home, '.cache', 'pypoetry', 'virtualenvs'))) await addVenv(d, 'poetry');
    const uvPythons = env.UV_PYTHON_INSTALL_DIR || path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'uv', 'python');
    for (const d of await pyListDirs(uvPythons)) {
      const bin = (await pyIsFile(path.join(d, 'bin', 'python3'))) ? path.join(d, 'bin', 'python3') : await pyVenvInterpreter(d);
      if (bin) found.push({ path: bin, version: (path.basename(d).match(/-(\d+\.\d+\.\d+[^-]*)-/) ?? [])[1] ?? '', name: '', kind: 'uv' });
    }
    const pyenvRoot = env.PYENV_ROOT || path.join(home, '.pyenv');
    for (const d of await pyListDirs(path.join(pyenvRoot, 'versions'))) {
      const bin = await pyVenvInterpreter(d);
      if (bin) found.push({ path: bin, version: /^\d/.test(path.basename(d)) ? path.basename(d) : await pyVenvVersion(d), name: path.basename(d), kind: 'pyenv' });
    }
    try {
      const list = await fs.readFile(path.join(home, '.conda', 'environments.txt'), 'utf8');
      for (const line of list.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        const bin = await pyVenvInterpreter(line);
        if (bin) found.push({ path: bin, version: '', name: path.basename(line), kind: 'conda' });
      }
    } catch { /* no conda */ }
    for (const root of [env.WORKON_HOME, path.join(home, '.virtualenvs'), path.join(home, '.local', 'share', 'virtualenvs')]) {
      if (root) for (const d of await pyListDirs(root)) await addVenv(d, 'virtualenv');
    }
  }

  // Every python3 on PATH, deduped by what the link resolves to.
  const seenReal = new Set();
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of ['python3', 'python']) {
      const p = path.join(dir, name);
      if (!(await pyIsFile(p))) continue;
      let real = p;
      try { real = await fs.realpath(p); } catch { /* keep p */ }
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      found.push({ path: p, version: '', name: '', kind: 'global' });
    }
  }

  // A venv's python links to its base interpreter, so the venv path itself is the identity.
  const seen = new Set();
  const out = [];
  for (const c of found) {
    if (seen.has(c.path)) continue;
    seen.add(c.path);
    out.push(c);
    if (out.length >= 40) break;
  }
  await Promise.all(out.map(async (c) => { if (!c.version) c.version = await pyRunVersion(c.path); }));
  return out.map((c) => ({ ...c, display: pyDisplay(c.path, workspaceAbs), label: pyLabel(c) }));
}

// No config-file warning for Python: ty sends the chosen interpreter as inline
// settings, which ty ranks above ty.toml and pyproject [tool.ty], and ty
// never reads pyrightconfig.json or [tool.pyright].
async function pyInterpreterView(workspaceAbs) {
  const [settings, candidates] = await Promise.all([
    lspReadSettings(workspaceAbs), pyCandidates(workspaceAbs),
  ]);
  const warning = null;
  const selected = typeof settings.shared?.python?.interpreter === 'string' ? settings.shared.python.interpreter : null;
  let current = null;
  if (selected) {
    current = candidates.find((c) => c.path === selected) ?? null;
    if (!current) {
      const dir = path.dirname(path.dirname(selected));
      const venv = await pyIsFile(path.join(dir, 'pyvenv.cfg'));
      const c = { path: selected, version: venv ? await pyVenvVersion(dir) : '', name: venv ? path.basename(dir) : '', kind: venv ? 'venv' : 'custom' };
      if (!c.version) c.version = await pyRunVersion(selected);
      current = { ...c, display: pyDisplay(selected, workspaceAbs), label: pyLabel(c) };
    }
  } else {
    // Nothing chosen: ty uses <workspace>/.venv when present, else PATH.
    current = candidates.find((c) => c.path.startsWith(path.join(workspaceAbs, '.venv') + path.sep))
      ?? candidates.find((c) => c.kind === 'global') ?? null;
  }
  return { workspace: toClientPath(workspaceAbs), selected, auto: !selected, current, candidates, warning };
}

async function apiPyInterpreters(res, params) {
  const workspaceAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  return sendJson(res, 200, await pyInterpreterView(workspaceAbs));
}

async function apiPySelect(req, res) {
  const body = await lspReadJson(req, res);
  if (!body) return;
  if (!isPlainObj(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });
  const unknown = Object.keys(body).filter((k) => !['workspace', 'path'].includes(k));
  if (unknown.length) return sendJson(res, 400, { error: `unknown field: ${unknown.join(', ')}` });
  const workspaceAbs = lspWorkspaceAbs(body.workspace);
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  let interpreter = null;
  if (body.path !== null && body.path !== undefined) {
    if (typeof body.path !== 'string' || !body.path.trim()) return sendJson(res, 400, { error: 'path must be a string or null' });
    // A bare `python` is ambiguous to a server, so everything is made absolute here:
    // ~ is the home folder, a relative path is against the workspace, and a
    // venv folder stands for its interpreter.
    // A bare name such as python3 is looked up on PATH.
    let p = body.path.trim();
    if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
    if (!/[\\/]/.test(p)) {
      for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
        if (await pyIsFile(path.join(dir, p))) { p = path.join(dir, p); break; }
      }
    }
    p = path.resolve(workspaceAbs, p);
    let st = null;
    try { st = await fs.stat(p); } catch { /* missing */ }
    if (st?.isDirectory()) p = await pyVenvInterpreter(p) ?? '';
    else if (!st?.isFile()) p = '';
    if (!p) return sendJson(res, 400, { error: `no Python interpreter at ${body.path}` });
    interpreter = p;
  }
  try {
    await lspUpdateSettings(workspaceAbs, (cur) => {
      cur.shared = lspMergePatch(cur.shared, { python: { interpreter } });
      return cur;
    });
  } catch (e) {
    return sendJson(res, 500, { error: `could not save settings: ${e.message}` });
  }
  await lspApplySettings(workspaceAbs);
  return sendJson(res, 200, await pyInterpreterView(workspaceAbs));
}

// --- Go toolchain picker -------------------------------------------------------
//   GET  /api/go/toolchains?workspace=  → same shape as the Python view
//   POST /api/go/toolchain {workspace, path|null} → saves the absolute `go`
//        binary in shared.go.binary and restarts this workspace's gopls, which
//        reads the toolchain from PATH and GOROOT at start (goSpawnEnv).

function goRun(bin, args) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let p;
    try {
      p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return finish(''); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } finish(''); }, 3000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(t); finish(''); });
    p.on('close', (code) => { clearTimeout(t); finish(code === 0 ? out : ''); });
  });
}

async function goIsExec(p) {
  try {
    if (!(await fs.stat(p)).isFile()) return false;
    await fs.access(p, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

// `go version go1.22.3 linux/amd64` → `1.22.3`; '' when it is not a go.
async function goVersion(bin) {
  return ((await goRun(bin, ['version'])).match(/go version go(\S+)/) ?? [])[1] ?? '';
}

// PATH first (what gopls gets with nothing chosen), then the usual install
// places: /usr/local/go, ~/sdk/go* and ~/go/bin/go1.x (golang.org/dl), and
// the GOROOT the PATH go reports.
async function goCandidates(workspaceAbs) {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'go.exe' : 'go';
  const found = []; // {path, kind}
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, exe);
    if (await goIsExec(p)) found.push({ path: p, kind: 'PATH' });
  }
  const pathGo = found[0]?.path;
  if (pathGo) {
    const goroot = (await goRun(pathGo, ['env', 'GOROOT'])).trim();
    if (goroot) found.push({ path: path.join(goroot, 'bin', exe), kind: 'GOROOT' });
  }
  found.push({ path: path.join('/usr/local/go/bin', exe), kind: 'system' });
  for (const d of await pyListDirs('/usr/lib')) if (/^go(-|lang|$)/.test(path.basename(d))) found.push({ path: path.join(d, 'bin', exe), kind: 'system' });
  if (home) {
    for (const d of await pyListDirs(path.join(home, 'sdk'))) if (/^go/.test(path.basename(d))) found.push({ path: path.join(d, 'bin', exe), kind: 'sdk' });
    try {
      for (const name of await fs.readdir(path.join(home, 'go', 'bin'))) {
        if (/^go(\d[\w.]*)?(\.exe)?$/.test(name)) found.push({ path: path.join(home, 'go', 'bin', name), kind: 'go/bin' });
      }
    } catch { /* no ~/go/bin */ }
  }
  const seenReal = new Set();
  const out = [];
  for (const c of found) {
    if (!(await goIsExec(c.path))) continue;
    let real = c.path;
    try { real = await fs.realpath(c.path); } catch { /* keep */ }
    if (seenReal.has(real)) continue;
    seenReal.add(real);
    out.push(c);
    if (out.length >= 20) break;
  }
  const withVersion = await Promise.all(out.map(async (c) => ({ ...c, version: await goVersion(c.path) })));
  return withVersion
    .filter((c) => c.version)
    .map((c) => ({ ...c, name: '', display: pyDisplay(c.path, workspaceAbs), label: `Go ${c.version} (${c.kind})` }));
}

// gopls's environment for the chosen go: GOROOT from the binary itself, and
// its bin dir first on PATH. A golang.org/dl wrapper (~/go/bin/go1.22.0) is
// not named `go`, so GOROOT/bin is what makes `go` resolve to it.
async function goSpawnEnv({ shared }) {
  const bin = shared?.go?.binary;
  if (typeof bin !== 'string' || !bin || !(await goIsExec(bin))) return null;
  const goroot = (await goRun(bin, ['env', 'GOROOT'])).trim();
  const dirs = [...new Set([goroot ? path.join(goroot, 'bin') : null, path.dirname(bin)].filter(Boolean))];
  const env = { PATH: [...dirs, process.env.PATH ?? ''].join(path.delimiter) };
  if (goroot) env.GOROOT = goroot;
  return env;
}

async function goToolchainView(workspaceAbs) {
  const [settings, candidates] = await Promise.all([lspReadSettings(workspaceAbs), goCandidates(workspaceAbs)]);
  const selected = typeof settings.shared?.go?.binary === 'string' ? settings.shared.go.binary : null;
  let current = null;
  if (selected) {
    current = candidates.find((c) => c.path === selected) ?? null;
    if (!current) {
      const version = await goVersion(selected);
      current = { path: selected, kind: 'custom', version, name: '', display: pyDisplay(selected, workspaceAbs), label: version ? `Go ${version} (custom)` : 'Go (missing)' };
    }
  } else {
    current = candidates.find((c) => c.kind === 'PATH') ?? null;
  }
  const warning = selected && !current.version ? `${selected} no longer runs; gopls falls back to the go on PATH.` : null;
  return { workspace: toClientPath(workspaceAbs), selected, auto: !selected, current, candidates, warning };
}

async function apiGoToolchains(res, params) {
  const workspaceAbs = lspWorkspaceAbs(params.get('workspace'));
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  return sendJson(res, 200, await goToolchainView(workspaceAbs));
}

async function apiGoSelect(req, res) {
  const body = await lspReadJson(req, res);
  if (!body) return;
  if (!isPlainObj(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });
  const unknown = Object.keys(body).filter((k) => !['workspace', 'path'].includes(k));
  if (unknown.length) return sendJson(res, 400, { error: `unknown field: ${unknown.join(', ')}` });
  const workspaceAbs = lspWorkspaceAbs(body.workspace);
  if (!workspaceAbs) return sendJson(res, 400, { error: 'workspace is outside the served root' });
  let binary = null;
  if (body.path !== null && body.path !== undefined) {
    if (typeof body.path !== 'string' || !body.path.trim()) return sendJson(res, 400, { error: 'path must be a string or null' });
    // Same rules as the Python picker: ~ is home, a bare name is looked up on
    // PATH, anything else is against the workspace. A folder stands for the
    // go inside it (a GOROOT or its bin).
    let p = body.path.trim();
    if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
    if (!/[\\/]/.test(p)) p = findOnPath(p) ?? p;
    p = path.resolve(workspaceAbs, p);
    let st = null;
    try { st = await fs.stat(p); } catch { /* missing */ }
    if (st?.isDirectory()) {
      const inDir = [path.join(p, 'bin', 'go'), path.join(p, 'go')];
      p = '';
      for (const c of inDir) if (await goIsExec(c)) { p = c; break; }
    } else if (!(await goIsExec(p))) p = '';
    if (!p || !(await goVersion(p))) return sendJson(res, 400, { error: `no Go toolchain at ${body.path} (\`go version\` did not answer)` });
    binary = p;
  }
  try {
    await lspUpdateSettings(workspaceAbs, (cur) => {
      cur.shared = lspMergePatch(cur.shared, { go: { binary } });
      return cur;
    });
  } catch (e) {
    return sendJson(res, 500, { error: `could not save settings: ${e.message}` });
  }
  // gopls takes the toolchain from its environment, so only a restart applies it.
  let restarted = 0;
  for (const s of [...lspServers.values()]) {
    if (s.kind !== 'gopls' || s.workspaceAbs !== workspaceAbs || s.state === 'exited' || s.state === 'stopping') continue;
    await lspStop(s);
    const r = await lspEnsure(s.kind, s.folderAbs, s.allowDownload, s.workspaceAbs);
    if (r.server) { lspLog(r.server, 'bridge', `restarted for a new go toolchain (replaces ${s.id})`); restarted++; }
  }
  return sendJson(res, 200, { ...(await goToolchainView(workspaceAbs)), restarted });
}

// A newer attach replaces the older socket; the server itself never notices.
lspWss.on('connection', (ws, req) => {
  // As on /api/pty: an 'error' with no listener crashes the process.
  ws.on('error', () => {});
  const url = new URL(req.url, `http://${req.headers.host}`);
  const s = lspServers.get(url.searchParams.get('id') ?? '');
  if (!s || s.state === 'exited' || s.state === 'stopping') {
    ws.close(4004, 'no such language server');
    return;
  }
  if (s.socket) lspDetach(s, s.socket, 4000, 'replaced by a newer attach');
  const sock = { n: ++lspSockSeq, ws, docs: new Set(), swallowInitialized: false };
  s.socket = sock;
  clearTimeout(s.idleTimer);
  s.idleTimer = null;
  ws.on('message', (raw) => {
    if (s.socket !== sock) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    try { lspFromBrowser(s, sock, msg); } catch (e) { console.error('lsp bridge:', e); }
  });
  ws.on('close', () => lspDetach(s, sock));
});

// Never outlive the server: same hooks as the terminals. SIGKILL to the
// whole group, because an exit hook cannot wait for a polite shutdown.
process.on('exit', () => {
  for (const s of lspServers.values()) lspKillGroup(s, 'SIGKILL');
  lspDropPidfile();
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!authorized(req, url)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  const px = parseProxyPath(url.pathname);
  if (px && px.rest !== null) return proxyUpgrade(req, socket, head, px, url);
  if (url.pathname === '/api/events') return eventsWss.handleUpgrade(req, socket, head, (ws) => eventsWss.emit('connection', ws, req));
  if (url.pathname === '/api/lsp') return lspWss.handleUpgrade(req, socket, head, (ws) => lspWss.emit('connection', ws, req));
  if (url.pathname !== '/api/pty') return socket.destroy();
  if (!pty) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
    return socket.destroy();
  }
  const open = () => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  if (!isTmuxId(url.searchParams.get('id'))) return open();
  effectiveSettings().then((settings) => (settings['chat.enabled'] ? open() : socket.destroy()), () => socket.destroy());
});

// --- public tunnel (optional) ----------------------------------------------
// `--tunnel` shells out to a tunnel binary as a CHILD process dialing
// 127.0.0.1:<port> — the local server never blocks on it and keeps working if
// it dies. Default provider is cloudflared's quick tunnel (no account, real
// TLS, WebSocket-verified). `--tunnel funnel` uses Tailscale Funnel for a
// stable hostname; note Funnel strips ?query on WS upgrades, so land on
// /?token= first to pick up the auth cookie before the terminal connects.
let tunnelChild = null;
// Set while a tunnel is being deliberately torn down and replaced, so the
// child's exit handler does not report a planned reroll as a failure.
let tunnelReplacing = false;
// The URL currently believed to work — what the heartbeat re-checks.
let liveTunnelUrl = null;
process.on('exit', () => { try { tunnelChild?.kill('SIGTERM'); } catch {} });

// Is a binary usable? spawnSync is the portable probe — `which` and `where`
// differ per platform and neither exists in a bare container.
function onPath(bin) {
  const r = spawnSync(bin, ['--version'], { stdio: 'ignore' });
  return !r.error;
}

// cloudflared is a ~35MB per-platform Go binary, so it cannot be an npm
// dependency without taxing every install for the few who tunnel. Fetch it
// once into a user cache dir instead — that keeps `--tunnel` a genuinely
// zero-setup flag, which is its entire reason to exist. No apt, no brew, no
// manual download, and every later run reuses the cached copy.
const TUNNEL_CACHE = path.join(os.homedir(), '.cache', 'gh-md-editor');

function cloudflaredAsset() {
  const arch = { x64: 'amd64', arm64: 'arm64', ia32: '386', arm: 'arm' }[process.arch];
  if (!arch) return null;
  if (process.platform === 'linux') return { asset: `cloudflared-linux-${arch}`, bin: 'cloudflared', tgz: false };
  // The macOS build is published only as a tarball, and only for amd64/arm64.
  if (process.platform === 'darwin' && (arch === 'amd64' || arch === 'arm64')) return { asset: `cloudflared-darwin-${arch}.tgz`, bin: 'cloudflared', tgz: true };
  if (process.platform === 'win32' && (arch === 'amd64' || arch === '386')) return { asset: `cloudflared-windows-${arch}.exe`, bin: 'cloudflared.exe', tgz: false };
  return null;
}

async function fetchCloudflared() {
  const a = cloudflaredAsset();
  if (!a) return { error: `no cloudflared build for ${process.platform}/${process.arch} — install it yourself and pass --tunnel-bin <path>` };
  const dest = path.join(TUNNEL_CACHE, a.bin);
  try { await fs.access(dest); return { bin: dest }; } catch { /* not cached yet */ }
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/${a.asset}`;
  console.log(`  tunnel: cloudflared is not installed — downloading it once to ${dest}`);
  try {
    const r = await fetch(url, { redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`);
    const buf = Buffer.from(await r.arrayBuffer());
    await fs.mkdir(TUNNEL_CACHE, { recursive: true });
    if (a.tgz) {
      const tar = path.join(TUNNEL_CACHE, a.asset);
      await fs.writeFile(tar, buf);
      const x = spawnSync('tar', ['-xzf', tar, '-C', TUNNEL_CACHE], { stdio: 'ignore' });
      await fs.rm(tar, { force: true });
      if (x.error || x.status !== 0) throw new Error('tar could not unpack the download');
    } else {
      // Write beside the target then rename: a killed download must never
      // leave a truncated binary that exists and fails forever after.
      await fs.writeFile(`${dest}.part`, buf);
      await fs.rename(`${dest}.part`, dest);
    }
    await fs.chmod(dest, 0o755).catch(() => {});
    console.log('  tunnel: cloudflared ready.');
    return { bin: dest };
  } catch (e) {
    return { error: `could not download cloudflared: ${String(e?.message ?? e)}` };
  }
}

async function resolveTunnelBin(provider) {
  if (tunnelBin) return { bin: tunnelBin };
  if (provider === 'funnel') {
    // Funnel cannot be auto-installed: it needs a root daemon and an
    // authenticated tailnet, neither of which this process can arrange.
    if (onPath('tailscale')) return { bin: 'tailscale' };
    return { error: 'tailscale is not installed. Funnel needs the daemon running and logged in (https://tailscale.com/download) — plain `--tunnel` needs nothing at all.' };
  }
  if (onPath('cloudflared')) return { bin: 'cloudflared' };
  return await fetchCloudflared();
}

async function startTunnel(provider) {
  const resolved = await resolveTunnelBin(provider);
  if (resolved.error) return { error: resolved.error };
  const bin = resolved.bin;
  const args = provider === 'funnel'
    ? ['funnel', String(port)]
    : ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ error: String(e?.message ?? e) });
    }
    tunnelChild = child;
    let out = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    // cloudflared prints the URL on stderr, tailscale on stdout — watch both.
    const scan = (d) => {
      out += d;
      const m = provider === 'funnel'
        ? /https:\/\/[^\s|]+\.ts\.net[^\s|]*/.exec(out)
        : /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(out);
      if (m) finish({ url: m[0].replace(/\/+$/, '') });
    };
    child.stdout.on('data', scan);
    child.stderr.on('data', scan);
    child.on('error', (e) => {
      finish({ error: e.code === 'ENOENT' ? `${bin} not found on PATH` : String(e.message ?? e) });
    });
    child.on('exit', (code) => {
      if (!done) finish({ error: `${bin} exited ${code} before printing a URL${out ? `:\n${out.trim().split('\n').slice(-4).join('\n')}` : ''}` });
      // A planned reroll kills this child on purpose; the flag is consumed
      // here rather than cleared at kill time because `exit` lands a tick or
      // more later, long after any synchronous reset would have run.
      else if (tunnelReplacing) tunnelReplacing = false;
      else console.error(`  !! tunnel process exited (${code}) — the public URL is dead; local server still up.`);
      if (tunnelChild === child) tunnelChild = null;
    });
    // No URL in 30s → give up but KEEP SERVING locally. Never exit non-zero
    // here — a missing tunnel binary must not reproduce the node-pty
    // silent-death failure shape.
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      finish({ error: 'no public URL after 30s — gave up (server keeps running locally)' });
    }, 30_000);
  });
}

// --- tunnel readiness -------------------------------------------------------
// cloudflared prints its URL the moment the edge accepts the connection, but
// the hostname's DNS record is created asynchronously and the wait is a
// lottery: measured 15s on one run and still NXDOMAIN at 133s on the very next
// run, same machine, same command. Printing that URL straight away is worse
// than merely premature — clicking a name that does not exist yet makes the
// resolver cache the negative answer, so the link keeps failing for minutes
// AFTER it goes live, and the only "fix" a user finds is to wait and rerun.
// Verify first, print second.
const TUNNEL_VERIFY_MS = 75_000;
const TUNNEL_ATTEMPTS = 3;
const TUNNEL_HEARTBEAT_MS = 60_000;

// Never ask the system resolver whether the hostname exists yet: on the
// machine this was debugged, that resolver was the one holding the poisoned
// negative entry. Public resolvers give an uncached second opinion.
const publicDns = new dns.promises.Resolver({ timeout: 3000, tries: 1 });
publicDns.setServers(['1.1.1.1', '8.8.8.8']);

async function resolvePublic(hostname) {
  try {
    const [ip] = await publicDns.resolve4(hostname);
    return ip ?? null;
  } catch {
    return null;
  }
}

// Any HTTP status proves the entire path works: DNS → edge → this process. A
// 401 from our own auth gate is a perfectly good yes.
function probeVia(url, ip, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const req = https.request(url, {
        method: 'GET',
        timeout: timeoutMs,
        // Dial the IP the public resolver just handed back. SNI and Host still
        // carry the real hostname, so this is the same request a browser
        // makes — minus any chance of a stale local DNS answer.
        // Two callback shapes, not one: Node 20 turned on autoSelectFamily,
        // which calls lookup with all:true and rejects a bare address string
        // as an invalid IP. Getting this wrong fails every probe silently.
        lookup: (_hostname, opts, cb) => (opts?.all
          ? cb(null, [{ address: ip, family: 4 }])
          : cb(null, ip, 4)),
      }, (res) => { res.resume(); done(res.statusCode ?? 0); });
      req.on('timeout', () => { req.destroy(); done(0); });
      req.on('error', () => done(0));
      req.end();
    } catch {
      done(0);
    }
  });
}

async function waitReachable(url, budgetMs) {
  const hostname = new URL(url).hostname;
  const started = Date.now();
  while (Date.now() - started < budgetMs) {
    const ip = await resolvePublic(hostname);
    if (ip && (await probeVia(url, ip, 5000)) > 0) return { ok: true, ms: Date.now() - started };
    await new Promise((r) => setTimeout(r, 3000));
  }
  return { ok: false, ms: Date.now() - started };
}

function killTunnel() {
  const child = tunnelChild;
  tunnelChild = null;
  if (!child) return;
  tunnelReplacing = true;
  try { child.kill('SIGTERM'); } catch {}
  // If that child somehow never reports its exit, the flag must not stay
  // raised and swallow the next genuine tunnel death.
  setTimeout(() => { tunnelReplacing = false; }, 5000).unref();
}

// Every cloudflared attempt draws a NEW random hostname, so a slow draw is
// worth abandoning rather than waiting out — a reroll has beaten the wait in
// every measurement. Funnel gets a single attempt: its hostname is fixed, so
// retrying would only ask for the same name again.
async function bringTunnelUp(provider) {
  const attempts = provider === 'funnel' ? 1 : TUNNEL_ATTEMPTS;
  for (let i = 1; i <= attempts; i++) {
    const started = await startTunnel(provider);
    // An error here is about the BINARY — missing, exited, never printed a
    // URL. No number of retries fixes that, so surface it now.
    if (started.error) return { error: started.error };
    console.log(`  tunnel: got ${started.url} — checking it actually answers before handing it to you…`);
    const seen = await waitReachable(started.url, TUNNEL_VERIFY_MS);
    if (seen.ok) return { url: started.url, ms: seen.ms };
    killTunnel();
    if (i < attempts) {
      console.warn(`  !! tunnel: that hostname never resolved after ${Math.round(seen.ms / 1000)}s — asking for a different one (${i + 1}/${attempts}).`);
    }
  }
  return { error: `${attempts > 1 ? `${attempts} tunnels came` : 'the tunnel came'} up but never became reachable from the public internet` };
}

function announceTunnel(r) {
  liveTunnelUrl = r.url;
  // Land the public URL in the registry too — a detached server's stdout goes
  // to a log file, so this is the only way `list-servers` can hand back a
  // working link.
  patchServer(port, { tunnelUrl: r.url });
  console.log('');
  console.log(`  PUBLIC: ${r.url}/?token=${auth}`);
  console.log(`  verified reachable${r.ms == null ? '' : ` in ${Math.round(r.ms / 1000)}s`} — it works right now, no waiting.`);
  console.log('  !! anyone with this full URL gets a shell as your user — share with care.');
  console.log('  !! the tunnel dies when this process exits; the URL is not reusable.');
}

// A quick tunnel can die quietly hours later — process killed, edge drops the
// connection, laptop slept. Re-roll and announce the replacement instead of
// leaving a dead link sitting in the scrollback as the only thing the user has.
function watchTunnel(provider) {
  let strikes = 0;
  const timer = setInterval(async () => {
    if (!liveTunnelUrl) return;
    const ip = await resolvePublic(new URL(liveTunnelUrl).hostname);
    const code = ip && tunnelChild ? await probeVia(liveTunnelUrl, ip, 5000) : 0;
    // Two misses before acting: one failed probe is usually this machine's
    // network blinking, not the tunnel dying.
    if (code > 0) { strikes = 0; return; }
    if (++strikes < 2) return;
    strikes = 0;
    console.warn('  !! tunnel: the public URL stopped answering — bringing up a replacement…');
    killTunnel();
    liveTunnelUrl = null;
    patchServer(port, { tunnelUrl: null });
    const next = await bringTunnelUp(provider);
    if (next.error) {
      console.warn(`  !! tunnel: could not replace it (${next.error}). Local server still up; will keep trying.`);
      return;
    }
    announceTunnel(next);
  }, TUNNEL_HEARTBEAT_MS);
  // Never hold the process open just to run a health check.
  timer.unref();
}

// Before listening: a previous instance that was SIGKILLed (or OOM-killed)
// may have left language servers behind. Then trim the indexes on disk, now
// and once a day.
lspSweepOrphans({ log: (m) => console.log(m) });
setTimeout(() => {
  const prune = () => lspPruneCaches({ inUse: lspDataDirsInUse(), log: (m) => console.log(m) }).catch(() => {});
  void prune();
  setInterval(prune, 24 * 3600 * 1000).unref();
}, 5000).unref();

watchUserSettings();
server.listen(port, host, () => {
  DEMO?.stopWhenIdle(server);
  progressSync.start();
  learnerSync.start();
  pomodoro.start();
  console.log(`gh-md-editor server mode`);
  console.log(`  root: ${ROOT}`);
  console.log(`  url:  http://${host}:${port}/${auth ? `?token=${auth}` : ''}`);
  // Register here and nowhere else: listen() succeeding is the first moment
  // the port is confirmed bound AND the token is final (a bare --tunnel mints
  // one above). This file is what `list-servers` reads and `down` signals.
  writeChatToken();
  registerServer({
    pid: process.pid,
    host,
    port,
    root: ROOT,
    auth: auth ?? null,
    tunnel: tunnel ?? null,
    // Recorded so a restart can replay the exact invocation: `upgrade` rebuilds
    // the argv from this entry and nothing else.
    tunnelBin: tunnelBin ?? null,
    tunnelUrl: null,
    version: VERSION,
    daemon: process.env.GH_MD_EDITOR_DAEMON === '1',
    log: process.env.GH_MD_EDITOR_LOG ?? null,
    startedAt: Date.now(),
  });
  void verdictLauncher();
  if (!pty) {
    console.warn('');
    console.warn('  !! terminal disabled — the prebuilt pty binary would not load:');
    console.warn(`  !!   ${ptyError}`);
    console.warn('  !! Editor, git, search and port forwarding all work regardless.');
    console.warn(`  !! No build tools are needed or wanted here: this is either a platform`);
    console.warn(`  !! with no prebuilt (${process.platform}-${process.arch}) or an install run with --omit=optional.`);
    console.warn('');
  }
  // git stays a host binary by design — anyone opening a source-control panel
  // has git. ripgrep no longer is: it ships with this package, so a warning
  // here means no prebuilt for this platform AND no host copy either.
  const missing = [];
  if (!rgBin) missing.push('rg');
  if (!onPath('git')) missing.push('git');
  if (missing.length) {
    console.warn('');
    if (missing.includes('rg')) console.warn('  !! ripgrep is unavailable — workspace search and quick open find nothing.');
    if (missing.includes('git')) console.warn('  !! git is not on PATH — the source-control panel stays empty.');
    console.warn(`  !!   Debian/Ubuntu: apt-get install -y ${missing.map((m) => (m === 'rg' ? 'ripgrep' : m)).join(' ')}`);
    console.warn(`  !!   macOS:         brew install ${missing.map((m) => (m === 'rg' ? 'ripgrep' : m)).join(' ')}`);
    console.warn('');
  }
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '::ffff:127.0.0.1';
  if (!loopback && !auth) {
    console.warn('');
    console.warn('  !! WARNING: listening on a non-loopback interface with NO auth.');
    console.warn('  !! The /api/pty terminal endpoint hands anyone who can reach this');
    console.warn('  !! port a full shell running as your user.');
    console.warn('  !! Opt in to auth: --auth <token>  (then open /?token=<token>)');
    console.warn('');
  }
  if (tunnel) {
    console.log(`  tunnel: starting ${tunnel}…`);
    bringTunnelUp(tunnel).then((r) => {
      if (r.error) {
        console.warn(`  !! tunnel failed: ${r.error}`);
        console.warn('  !! local server unaffected — the url above still works on this machine.');
        return;
      }
      announceTunnel(r);
      watchTunnel(tunnel);
    });
  }
});
