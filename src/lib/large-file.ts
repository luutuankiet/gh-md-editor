// Opening a text file too big for /api/file's one-shot JSON read.
//
// /api/file/stream sends the raw bytes with a Content-Length, and this reads
// them chunk by chunk: each chunk is decoded, split into lines and appended to
// a line array, so no single string of the whole file is ever built (Firefox
// caps a string at 1 GB, and the JSON path needs the file three times over).
// The lines become a CodeMirror Text, which is what a viewer renders from.
//
// Anything that wants a big file's text goes through streamTextFile: the large
// file viewer does, and a table or query view can take the same Text (or its
// lines) without reading the file a second time.

import { Text } from '@codemirror/state';
import { setting } from './settings-schema.svelte';

export interface StreamProgress {
  loaded: number;
  total: number;
}

export interface StreamedFile {
  doc: Text;
  size: number;
  mtimeMs: number;
  // The file's own line ending, so a caller turning the Text back into a
  // string (doc.sliceString(0, doc.length, eol)) gets the bytes on disk.
  eol: '\n' | '\r\n';
}

export class BinaryFileError extends Error {}

// VS Code's own key, in MB, so a settings.json shared with VS Code sets both.
export function largeFileLimitBytes(): number {
  const mb = Number(setting<number>('workbench.editorLargeFileConfirmation'));
  return (Number.isFinite(mb) && mb > 0 ? mb : 20) * 1024 * 1024;
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export async function streamTextFile(
  path: string,
  opts: { signal?: AbortSignal; onProgress?: (p: StreamProgress) => void } = {},
): Promise<StreamedFile> {
  const res = await fetch(`/api/file/stream?path=${encodeURIComponent(path)}`, { signal: opts.signal });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (data.binary) throw new BinaryFileError('binary file');
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }
  const total = Number(res.headers.get('content-length')) || 0;
  const mtimeMs = Number(res.headers.get('x-mtime-ms')) || 0;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  const lines: string[] = [];
  let tail = '';
  let loaded = 0;
  let lastPaint = 0;
  let eol: '\n' | '\r\n' | null = null;
  const take = (text: string) => {
    // A chunk ending in \r may be half of a \r\n; hold it for the next one.
    const all = tail + text;
    const cr = all.endsWith('\r') ? 1 : 0;
    const parts = all.slice(0, all.length - cr).split(/\r\n?|\n/);
    tail = (parts.pop() ?? '') + (cr ? '\r' : '');
    for (const p of parts) lines.push(p);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    loaded += value.byteLength;
    const text = decoder.decode(value, { stream: true });
    if (eol === null && text.includes('\n')) eol = text.includes('\r\n') ? '\r\n' : '\n';
    take(text);
    const now = performance.now();
    if (now - lastPaint > 50) {
      lastPaint = now;
      opts.onProgress?.({ loaded, total });
      // One frame to paint the bar; reads alone would starve the renderer.
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  take(decoder.decode());
  lines.push(tail.endsWith('\r') ? tail.slice(0, -1) : tail);
  if (tail.endsWith('\r')) lines.push('');
  opts.onProgress?.({ loaded, total: total || loaded });
  return { doc: Text.of(lines), size: loaded, mtimeMs, eol: eol ?? '\n' };
}

// Docs of opened large files, by tab path. Kept out of Svelte state on
// purpose: a $state proxy over millions of lines would cost more than the
// file itself.
export const largeDocs = new Map<string, Text>();
