// The attempts log of an exercise (`.grade/attempts.jsonl`) as rows with an id
// each, and the form of it that is sent to the sync service.
// Works on text only; exercises.mjs reads and appends the file.
import { createHash, randomUUID } from 'node:crypto';

const MAX_LOG = 256 * 1024; // bytes of JSON sent; the newest rows are kept
const MAX_EID = 100;        // what the service takes

const sha1 = (text) => createHash('sha1').update(text).digest('hex');
const isEid = (v) => typeof v === 'string' && v !== '' && v.length <= MAX_EID;

export const newEid = () => randomUUID();

// Rows in file order, each with an `eid`. A row written before there were ids
// gets one from its own line and how many equal lines came before it, so it is
// the same on every read as long as the line stays. The file is not changed.
export function parseAttempts(text) {
  const rows = [];
  const seen = new Set();
  const equal = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; } // a torn line is skipped, not fatal
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const nth = equal.get(line) ?? 0;
    equal.set(line, nth + 1);
    const eid = isEid(row.eid) ? row.eid : `old-${sha1(`${line}\0${nth}`)}`;
    if (seen.has(eid)) continue; // the same row delivered twice
    seen.add(eid);
    rows.push({ ...row, eid });
  }
  return rows;
}

// Rows by time. One done on another computer is appended when it comes home, so
// it can stand below newer ones. Equal times keep their order, and a row
// without a time keeps its place.
export function byTime(rows) {
  const timed = rows.filter((r) => Number.isFinite(Date.parse(r.ts))).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  let next = 0;
  return rows.map((r) => (Number.isFinite(Date.parse(r.ts)) ? timed[next++] : r));
}

// → {hash, rows} for the service. Chats stay on this host, so their ids and
// the rows that only say a chat was deleted are left out.
export function attemptLog(rows) {
  const kept = [];
  let bytes = 0;
  for (const { session_id, ...row } of rows.filter((r) => r.event !== 'chat-deleted').reverse()) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > MAX_LOG) break;
    kept.unshift(row);
  }
  return { hash: sha1(JSON.stringify(kept)), rows: kept };
}
