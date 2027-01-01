// Blueprints: the full text copy of an exercise kept by the sync service, so an
// exercise deleted on its host can still be read, restored into the exercise
// folder of this host, or removed from the cloud for good. Each call goes
// through this server, which holds the sync password.
import { currentWorkspace } from './lsp-control.svelte';

export type BlueprintFile = { path: string; text: string };
export type Blueprint = {
  host: string; id: string; name: string; topic: string; path: string;
  files: BlueprintFile[]; entry: string | null; skipped: { path: string; reason: string }[]; legacy: boolean; partial: boolean;
  canStartFresh: boolean;   // its starting files were kept too
};

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export function readBlueprint(host: string, id: string): Promise<Blueprint> {
  return call<Blueprint>(`/api/sync/blueprint?${new URLSearchParams({ host, id })}`);
}

// `fresh` puts the starting files back in place, `last` keeps the learner's answer.
export type RestoreMode = 'fresh' | 'last';

// The open workspace becomes the restored exercise's project. `path` is a client
// path: absolute when the exercise folder is outside the served folder.
// 409 with a plain reason when the target folder already exists.
export function restoreBlueprint(host: string, id: string, mode: RestoreMode): Promise<{ path: string }> {
  return call<{ path: string }>('/api/sync/restore', { host, id, mode, workspace: currentWorkspace() });
}

export async function forgetBlueprint(host: string, id: string): Promise<void> {
  await call('/api/sync/forget', { host, id });
}

// What to read first (the README, without one the entry file), then the
// learner's files, then .grade/ ones; alphabetical inside each.
export function sortFiles({ files, entry }: Pick<Blueprint, 'files' | 'entry'>): BlueprintFile[] {
  const first = files.some((f) => f.path === 'README.md') ? 'README.md' : entry;
  const rank = (p: string) => (p === first ? 0 : p.startsWith('.grade/') ? 2 : 1);
  return [...files].sort((a, b) => rank(a.path) - rank(b.path) || a.path.localeCompare(b.path));
}

// `8 files, 34 KB`, or '' when the size is not known (an older service).
export function blueprintSize(files?: number, bytes?: number): string {
  if (!files) return '';
  const kb = bytes ? (bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024)} KB`) : '';
  return `${files} file${files === 1 ? '' : 's'}${kb ? `, ${kb}` : ''}`;
}
