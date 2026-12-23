// The search API key belongs to the address it was entered for. When the
// endpoint moves to another origin, by any route or by hand in settings.json,
// the saved key is held back until it is entered again.
// The file keeps a hash of the key and the origin, never the key.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const KEY = 'learnerSearch.apiKey';
const ENDPOINT = 'learnerSearch.endpoint';
const hashOf = (key) => createHash('sha256').update(key).digest('hex');
const originOf = (endpoint) => { try { return new URL(String(endpoint ?? '').trim()).origin; } catch { return null; } };

export function createKeyPin(file) {
  let turn = Promise.resolve();
  const inTurn = (work) => {
    const mine = turn.then(work);
    turn = mine.catch(() => {});
    return mine;
  };
  // A missing file means no pin yet. One that cannot be read must not free the key.
  async function read() {
    let text;
    try { text = await fs.readFile(file(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    try { return JSON.parse(text); } catch { return { key: null, origin: null, broken: true }; }
  }
  async function write(key, origin) {
    await fs.mkdir(path.dirname(file()), { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ key: hashOf(key), origin }), { mode: 0o600 });
    await fs.rename(tmp, file());
  }

  // May this key go to this endpoint? The first use of a new key pins it.
  const allowed = (key, endpoint, pin) => inTurn(async () => {
    const saved = await read();
    const origin = originOf(endpoint);
    if (saved?.broken) return false;
    if (saved?.key === hashOf(key)) return saved.origin === origin;
    if (pin) await write(key, origin);
    return true;
  });

  // Runs before a settings write. `before` is the settings now, `changes` what is written.
  const saving = (before, changes) => inTurn(async () => {
    const entered = String(changes[KEY] ?? '').trim();
    const old = String(before[KEY] ?? '').trim();
    if (entered) {
      const origin = originOf(ENDPOINT in changes ? changes[ENDPOINT] : before[ENDPOINT]);
      if (origin) await write(entered, origin);
      else await fs.rm(file(), { force: true });
    } else if (ENDPOINT in changes && old && originOf(before[ENDPOINT])) {
      const saved = await read();
      if (!saved?.broken && saved?.key !== hashOf(old)) await write(old, originOf(before[ENDPOINT]));
    }
  });

  return { allowed, saving };
}
