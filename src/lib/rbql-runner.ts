// Runs RBQL queries in a classic (non-module) Web Worker.
//
// rbql builds each query as JavaScript source and runs it with a direct eval
// that assigns names it never declares (a, NR, ...). Inside an ES module, which
// is always strict mode, that throws "assignment to undeclared variable a" on
// the first record. A classic worker that loads the untouched rbql.js with
// importScripts stays in sloppy mode, and keeps a long query off the UI thread.
import rbqlUrl from 'rbql/rbql.js?url';

const WORKER_SRC = `
var exports = {}, module = { exports: exports };
var table = null, names = null;
onmessage = async function (ev) {
  var m = ev.data;
  if (m.type === 'load') {
    if (!self.rbql) { importScripts(m.url); self.rbql = exports; }
    table = m.table; names = m.names;
    postMessage({ id: m.id, ok: true });
    return;
  }
  var out = [], warnings = [], outNames = [];
  try {
    await self.rbql.query_table(m.query, table, out, warnings, null, names, null, outNames, true);
    postMessage({ id: m.id, ok: true, out: out.length > m.cap ? out.slice(0, m.cap) : out, total: out.length, warnings: warnings, outNames: outNames });
  } catch (e) {
    var info;
    try { info = self.rbql.exception_to_error_info(e); } catch (_) { info = ['error', String(e)]; }
    postMessage({ id: m.id, ok: false, error: info[0] + ': ' + info[1] });
  }
};
`;

/** `out` holds at most `cap` rows; `total` is the full result size. */
export interface RbqlResult { out: unknown[][]; total: number; warnings: string[]; outNames: string[] }

export class RbqlRunner {
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private loaded: unknown = null;

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const blob = new Blob([WORKER_SRC], { type: 'text/javascript' });
    const w = new Worker(URL.createObjectURL(blob));
    w.onmessage = (ev) => {
      const p = this.pending.get(ev.data.id);
      if (!p) return;
      this.pending.delete(ev.data.id);
      if (ev.data.ok) p.resolve(ev.data);
      else p.reject(new Error(ev.data.error));
    };
    w.onerror = (ev) => {
      for (const p of this.pending.values()) p.reject(new Error(ev.message || 'RBQL worker failed'));
      this.pending.clear();
    };
    this.worker = w;
    return w;
  }

  private call(msg: Record<string, unknown>): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ensure().postMessage({ ...msg, id });
    });
  }

  /** Sends the table to the worker; skipped when the same table is already there. */
  async load(key: unknown, table: string[][], names: string[] | null): Promise<void> {
    if (this.loaded === key) return;
    this.loaded = null;
    await this.call({ type: 'load', url: new URL(rbqlUrl, location.href).href, table, names });
    this.loaded = key;
  }

  query(query: string, cap: number): Promise<RbqlResult> {
    return this.call({ type: 'query', query, cap });
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) p.reject(new Error('RBQL console closed'));
    this.pending.clear();
  }
}
