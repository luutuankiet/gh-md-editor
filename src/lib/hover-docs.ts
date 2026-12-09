// Offline reference cards for hover: a vendored JSON catalog (label, source note, entries keyed by the name as
// written in code) and one renderer, so every catalog (dbt built-ins, a SQL dialect's functions) hovers alike.
export type DocEntry = { kind?: string; sig?: string; returns?: string; doc: string; example?: string; url?: string };
export type DocCatalog = { label: string; source?: string; entries: Record<string, DocEntry> };

/** Entry for name, trying it as written then lower-cased (SQL is case-insensitive, Jinja is not). */
export function lookupDoc(cat: DocCatalog, name: string, caseless = false): DocEntry | null {
  return cat.entries[name] ?? (caseless ? cat.entries[name.toLowerCase()] ?? null : null);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Card HTML: signature, kind and return type, doc string, example, docs link. Styled by .cm-dbt-hover. */
export function docCardHtml(name: string, e: DocEntry, label: string): string {
  return '<pre class="sig">' + esc(e.sig || name) + '</pre>' +
    '<p class="k">' + esc(e.kind || 'function') + (e.returns ? ' · returns <code>' + esc(e.returns) + '</code>' : '') + '</p>' +
    e.doc.split(/\n\s*\n/).map((para) => /^```\n[^]*\n```$/.test(para)
      ? '<pre class="ex">' + esc(para.slice(4, -4)) + '</pre>'
      : '<p>' + esc(para).replace(/\n/g, '<br>') + '</p>').join('') +
    (e.example ? '<pre class="ex">' + esc(e.example) + '</pre>' : '') +
    (e.url ? '<p><a href="' + esc(e.url) + '" target="_blank" rel="noopener">' + esc(label) + '</a></p>' : '');
}
