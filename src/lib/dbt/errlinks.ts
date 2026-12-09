import { toTabPath } from './api';
// Splits a dbt error message into text and file:line links. dbt names the file as "(models/x.sql)" or
// "models/x.sql:12", and the line, when it knows it, as "line 12" after the path.
export type ErrPart = { text: string; path?: string; line?: number };

const FILE = /((?:[\w.-]+\/)*[\w.-]+\.(?:sql|ya?ml|py|csv|md))(?::(\d+))?/g;

export function errorParts(msg: string): ErrPart[] {
  const out: ErrPart[] = [];
  let last = 0;
  for (const m of msg.matchAll(FILE)) {
    const i = m.index ?? 0;
    if (msg.slice(Math.max(0, i - 7), i) === 'remote ') continue; // "(from remote system.sql)": the unsaved buffer, no file
    if (i > last) out.push({ text: msg.slice(last, i) });
    let line = m[2] ? Number(m[2]) : undefined;
    if (!line) { const after = /^[^\n]{0,80}?\bline (\d+)/.exec(msg.slice(i + m[0].length)); if (after) line = Number(after[1]); }
    out.push({ text: m[0], path: m[1], line });
    last = i + m[0].length;
  }
  if (last < msg.length) out.push({ text: msg.slice(last) });
  return out;
}

// rel: a path as dbt prints it in a message (workspace-relative).
export function openErrorFile(rel: string, line?: number) { openDbtPath(toTabPath(rel), line); }

// path: a path the dbt routes returned (the server already put it in the tab shape).
export function openDbtPath(path: string, line?: number) {
  window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path, line: line ?? 1 } }));
}
