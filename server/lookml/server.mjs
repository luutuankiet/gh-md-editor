// The bundled LookML language server: LSP over stdio, hover only, no
// dependencies. Started by the IDE server like any other language server, see
// `bundled` at LSP_KINDS in ../index.mjs. Only protocol goes to stdout; the
// log goes to stderr, which the IDE shows as the server's log.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fileKind, hoverAt, scan } from './lookml.mjs';

// The environment variable lets a test use its own small dictionary.
const DATA_FILE = process.env.LOOKML_PARAMETERS_FILE || fileURLToPath(new URL('./parameters.json', import.meta.url));
const SYNC_FULL = 1;
const ERR = { parse: -32700, invalidRequest: -32600, methodNotFound: -32601, internal: -32603, notInitialized: -32002 };

const log = (text) => process.stderr.write(`${text}\n`);

function loadDictionary() {
  try {
    const data = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
    log(`lookml: ${Object.keys(data.entries).length} dictionary entries`);
    return data;
  } catch (e) {
    log(e.code === 'ENOENT'
      ? 'lookml: no data file (parameters.json is missing), hovers stay empty'
      : `lookml: the data file cannot be read, hovers stay empty: ${e.code ?? e.message}`);
    return { scopes: {}, entries: {} };
  }
}

const dictionary = loadDictionary();

// --- documents -------------------------------------------------------------------

// uri → {text, kind, hits, lines}; hits and lines are filled by the first hover
// after a change.
const docs = new Map();

function setText(uri, text) {
  let name = uri.slice(uri.lastIndexOf('/') + 1);
  try { name = decodeURIComponent(name); } catch {}
  docs.set(uri, { text, kind: fileKind(name), hits: null, lines: null });
}

function lineStarts(text) {
  const starts = [0];
  for (const m of text.matchAll(/\r\n|\r|\n/g)) starts.push(m.index + m[0].length);
  return starts;
}

function hover({ textDocument, position }) {
  const doc = docs.get(textDocument?.uri);
  if (!doc) return null;
  doc.lines ??= lineStarts(doc.text);
  doc.hits ??= scan(doc.text, doc.kind);
  const start = doc.lines[position?.line];
  if (start === undefined || !(position.character >= 0)) return null;
  const offset = start + position.character;
  if (offset > doc.text.length || offset >= (doc.lines[position.line + 1] ?? Infinity)) return null;
  const found = hoverAt(dictionary, doc.hits, offset, doc.kind);
  if (!found) return null;
  // A name never spans lines, so both ends are on the line asked about.
  return {
    contents: { kind: 'markdown', value: found.markdown },
    range: {
      start: { line: position.line, character: found.from - start },
      end: { line: position.line, character: found.to - start },
    },
  };
}

// --- protocol ----------------------------------------------------------------------

let initialized = false;
let shutDown = false;

function send(msg) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg }), 'utf8');
  process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
}

const fail = (id, code, message) => send({ id, error: { code, message } });

const requests = {
  initialize() {
    initialized = true;
    return {
      capabilities: {
        positionEncoding: 'utf-16',
        textDocumentSync: { openClose: true, change: SYNC_FULL },
        hoverProvider: true,
      },
      serverInfo: { name: 'lookml' },
    };
  },
  shutdown() {
    shutDown = true;
    return null;
  },
  'textDocument/hover': hover,
};

const notifications = {
  exit: () => process.exit(shutDown ? 0 : 1),
  'textDocument/didOpen': ({ textDocument }) => setText(textDocument.uri, textDocument.text),
  'textDocument/didChange': ({ textDocument, contentChanges }) => {
    // Full sync: each change is the whole file and the last one stands.
    const last = contentChanges.at(-1);
    if (last) setText(textDocument.uri, last.text);
  },
  'textDocument/didClose': ({ textDocument }) => docs.delete(textDocument.uri),
};

function answer({ id, method, params }) {
  if (shutDown) return fail(id, ERR.invalidRequest, 'the server is shutting down');
  if (!Object.hasOwn(requests, method)) return fail(id, ERR.methodNotFound, `method not found: ${method}`);
  if (!initialized && method !== 'initialize') return fail(id, ERR.notInitialized, 'initialize comes first');
  try {
    return send({ id, result: requests[method](params ?? {}) });
  } catch (e) {
    log(`lookml: ${method} failed: ${e.message}`);
    return fail(id, ERR.internal, e.message);
  }
}

function receive(body) {
  let msg;
  try {
    msg = JSON.parse(body);
  } catch (e) {
    return fail(null, ERR.parse, e.message);
  }
  // Without a method it is a response, and this server never asks anything.
  if (!msg || typeof msg.method !== 'string') return undefined;
  if (msg.id !== undefined) return answer(msg);
  if (!Object.hasOwn(notifications, msg.method)) return undefined;
  try {
    return notifications[msg.method](msg.params ?? {});
  } catch (e) {
    return log(`lookml: ${msg.method} failed: ${e.message}`);
  }
}

// Content-Length counts bytes, so the split happens on bytes and only a whole
// body is decoded. Chunks are joined once enough of them have arrived.
let chunks = [];
let held = 0;
let wanted = 0;

function onBytes(chunk) {
  chunks.push(chunk);
  held += chunk.length;
  if (held < wanted) return;
  let buf = Buffer.concat(chunks);
  wanted = 0;
  for (;;) {
    const sep = buf.indexOf('\r\n\r\n');
    if (sep < 0) break;
    const length = /^content-length: *(\d+)/im.exec(buf.toString('latin1', 0, sep));
    const start = sep + 4;
    const end = start + Number(length?.[1] ?? 0);
    if (buf.length < end) {
      wanted = end;
      break;
    }
    if (length) receive(buf.toString('utf8', start, end));
    buf = buf.subarray(end);
  }
  chunks = [buf];
  held = buf.length;
}

process.stdin.on('data', onBytes);
// The editor is gone: nothing is left to answer.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
