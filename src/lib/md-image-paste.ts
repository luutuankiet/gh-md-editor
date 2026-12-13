// Paste or drop an image into a server-mode markdown editor: the file is
// uploaded next to the document and a reference to it is inserted where the
// paste or drop happened. Browser only; the naming rules live in md-images.ts.

import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { TAB_DND_MIME, PATH_DND_MIME } from './dnd';
import { imageExtension, imageFolder, imageStamp, imageTarget, pastedImageText } from './md-images';

export type ImagePasteOptions = {
  /** The markdown file's server path (the tab's path). */
  docPath: () => string;
  /** The paste folder setting, `${documentBaseName}` not yet filled in. */
  folderSetting: () => string;
  /** The paste width setting; 0 means plain `![image](path)`. */
  width: () => number;
  /** Shows a short message to the user. */
  notice: (msg: string) => void;
};

// An insert waiting for its upload. Both ends are mapped through every edit
// made while the upload runs, so typing elsewhere does not misplace it.
type Pending = { from: number; to: number };

export function imagePaste(opts: ImagePasteOptions): Extension {
  const pending = new Set<Pending>();
  // Names handed out but possibly not on disk yet, so two pastes in the same
  // second never pick the same file.
  const reserved = new Set<string>();

  const track = EditorView.updateListener.of((u) => {
    if (!u.docChanged || !pending.size) return;
    for (const p of pending) {
      p.from = u.changes.mapPos(p.from, -1);
      p.to = Math.max(p.from, u.changes.mapPos(p.to, 1));
    }
  });

  function isFileDrag(dt: DataTransfer | null): boolean {
    if (!dt) return false;
    const types = Array.from(dt.types);
    if (types.includes(TAB_DND_MIME) || types.includes(PATH_DND_MIME)) return false;
    return types.includes('Files');
  }

  async function run(view: EditorView, files: File[], from: number, to: number) {
    const slot: Pending = { from, to };
    pending.add(slot);
    try {
      const docPath = opts.docPath();
      if (!docPath || /^[a-z][a-z\d+.-]*:/i.test(docPath)) {
        opts.notice('Save the file first: a pasted image is stored next to it');
        return;
      }
      const folder = imageFolder(opts.folderSetting(), docPath);
      const width = Math.max(0, Number(opts.width()) || 0);
      const refs: string[] = [];
      for (const file of files) {
        const ext = imageExtension(file.type);
        if (!ext) continue;
        const target = await freeTarget(docPath, folder, ext);
        const err = await upload(target.serverPath, file);
        if (err) {
          reserved.delete(target.serverPath);
          opts.notice(`Image upload failed: ${err}`);
          continue;
        }
        refs.push(target.ref);
      }
      if (!refs.length || view.state.doc.length < slot.from) return;
      const parts = refs.map((r) => pastedImageText(r, width));
      const text = parts.map((p) => p.text).join('\n\n');
      const last = parts[parts.length - 1];
      const lastAt = slot.from + text.length - last.text.length;
      view.dispatch({
        changes: { from: slot.from, to: slot.to, insert: text },
        selection: { anchor: lastAt + last.altFrom, head: lastAt + last.altTo },
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      view.focus();
    } finally {
      pending.delete(slot);
    }
  }

  // `<stamp>.<ext>`, else `<stamp>-1.<ext>`, `-2`, ... : one existence probe
  // for every candidate, then the first name neither on disk nor reserved.
  async function freeTarget(docPath: string, folder: string, ext: string) {
    const stamp = imageStamp(new Date());
    const cands = Array.from({ length: 20 }, (_, i) => imageTarget(docPath, folder, `${stamp}${i ? `-${i}` : ''}.${ext}`));
    let existing = new Set<string>();
    try {
      const qs = cands.map((c) => `path=${encodeURIComponent(c.serverPath)}`).join('&');
      const r = await fetch(`/api/exists?${qs}`);
      if (r.ok) existing = new Set(((await r.json()).existing ?? []) as string[]);
    } catch { /* no probe: the reserved set still keeps this session's names apart */ }
    let pick = cands.find((c) => !existing.has(c.serverPath) && !reserved.has(c.serverPath));
    // Twenty images in one second, all taken: fall back to a random suffix.
    pick ??= imageTarget(docPath, folder, `${stamp}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
    reserved.add(pick.serverPath);
    return pick;
  }

  async function upload(serverPath: string, file: File): Promise<string> {
    try {
      const r = await fetch('/api/upload', {
        method: 'POST',
        headers: { 'x-gmd-path': encodeURIComponent(serverPath) },
        body: file,
      });
      if (r.ok) return '';
      let msg = `HTTP ${r.status}`;
      try { msg = (await r.json()).error ?? msg; } catch { /* keep the status */ }
      return msg;
    } catch (e) {
      return e instanceof Error ? e.message : 'network error';
    }
  }

  // Files only, read synchronously: the DataTransfer is emptied once the
  // event handler returns.
  function filesOf(dt: DataTransfer): File[] {
    const out: File[] = [];
    for (const f of Array.from(dt.files ?? [])) out.push(f);
    if (!out.length) {
      for (const it of Array.from(dt.items ?? [])) {
        if (it.kind !== 'file') continue;
        const f = it.getAsFile();
        if (f) out.push(f);
      }
    }
    return out;
  }

  const handlers = EditorView.domEventHandlers({
    paste(e, view) {
      const dt = e.clipboardData;
      if (!dt) return false;
      const files = filesOf(dt);
      if (!files.length) return false;
      // Copying from an office app or a web page puts text beside a picture
      // of it; the text is what the writer wants then.
      if (dt.getData('text/plain')) return false;
      const images = files.filter((f) => imageExtension(f.type));
      e.preventDefault();
      if (!images.length) {
        opts.notice('Only images can be pasted into a markdown file');
        return true;
      }
      const sel = view.state.selection.main;
      void run(view, images, sel.from, sel.to);
      return true;
    },
    dragover(e) {
      if (!isFileDrag(e.dataTransfer)) return false;
      // The shell ignores file drags, so without this the browser never
      // fires drop here and opens the file in the tab instead.
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      return true;
    },
    drop(e, view) {
      if (!isFileDrag(e.dataTransfer)) return false;
      const files = filesOf(e.dataTransfer!);
      e.preventDefault();
      if (!files.length) return true;
      const images = files.filter((f) => imageExtension(f.type));
      if (!images.length) {
        opts.notice('Only images can be dropped into a markdown file');
        return true;
      }
      if (images.length < files.length) opts.notice('Skipped files that are not images');
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head;
      void run(view, images, pos, pos);
      return true;
    },
  });

  return [handlers, track];
}
