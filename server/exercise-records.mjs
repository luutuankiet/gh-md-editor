// What the server remembers about an exercise beyond its own folder: when it
// was last opened and which files were open. One JSON file per exercise, each
// replaced whole by a rename, so two servers writing at once cannot tear one
// and there is no shared file to fight over. The last writer wins.
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';

const VERSION = 1;

export function createRecords(dirOf) {
  const chains = new Map();
  const warned = new Set();
  const fileOf = (real) => path.join(dirOf(), `${crypto.createHash('sha256').update(real).digest('hex').slice(0, 16)}.json`);

  // → a record, null when there is none or it cannot be read, or {newer:true}.
  async function load(file) {
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch { return null; }
    let rec = null;
    try { rec = JSON.parse(text); } catch { /* reported below */ }
    if (rec?.version > VERSION) return { newer: true };
    if (rec?.version === VERSION && typeof rec.path === 'string' && fileOf(rec.path) === file) {
      return { ...rec, openFiles: Array.isArray(rec.openFiles) ? rec.openFiles.filter((f) => typeof f === 'string') : [] };
    }
    if (!warned.has(file)) console.error(`exercises: ignoring unreadable record ${file}`);
    warned.add(file);
    return null;
  }

  function chained(real, work) {
    const prev = chains.get(real) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(work);
    chains.set(real, next);
    next.finally(() => { if (chains.get(real) === next) chains.delete(real); }).catch(() => {});
    return next;
  }

  return {
    async all() {
      const names = await fs.readdir(dirOf()).catch(() => []);
      const recs = await Promise.all(names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).map((n) => load(path.join(dirOf(), n))));
      return new Map(recs.filter((r) => r && !r.newer).map((r) => [r.path, r]));
    },
    // `alive` is asked right before the write, so a late save from a second
    // browser cannot bring back the record of a deleted exercise.
    save: (real, openFiles, alive) => chained(real, async () => {
      const file = fileOf(real);
      const old = await load(file);
      if (old?.newer) return 'newer';
      const files = openFiles ?? old?.openFiles ?? [];
      const rec = { version: VERSION, path: real, lastOpenedAt: new Date().toISOString(), openFiles: files };
      await fs.mkdir(dirOf(), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(rec, null, 2) + '\n', 'utf8');
      if (!(await alive())) {
        await fs.rm(tmp, { force: true });
        return 'gone';
      }
      await fs.rename(tmp, file);
      return JSON.stringify(old?.openFiles) === JSON.stringify(files) ? 'same' : 'changed';
    }),
    remove: (real) => chained(real, () => fs.rm(fileOf(real), { force: true })),
  };
}
