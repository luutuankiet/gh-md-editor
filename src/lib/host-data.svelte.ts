// Ignored exercise folders, and taking this host's rows out of the sync
// service: the calls of server/exercise-host-data.mjs and what the page shows.

export type IgnoredFolder = { folder: string; count: number; exists: boolean };
export type Suggestion = { folder: string; total: number; copies: number; hosts: string[] };
export type HostInfo = {
  root: string; ignored: IgnoredFolder[]; suggestions: Suggestion[];
  sync: {
    enabled: boolean; host: string; openUrl: string; configured: boolean; error: string | null;
    rows: number; archived: number; lastCopies: number; otherHosts: string[]; cloudOpenUrl: string; known: boolean;
  };
  removal: { host: string; at: string; error: string | null; running: boolean } | null;
};
export type PreviewRow = { id: string; path: string; name: string; topic: string; archived: boolean; copyOf: string[] };
export type FolderPreview = {
  folder: string; exists: boolean; alreadyIgnored: boolean; holdsRoot: boolean;
  items: PreviewRow[]; total: number; copies: number; archived: number; archivedKept: number;
  sync: { enabled: boolean; host: string; configured: boolean; error: string | null; rows: number };
};
export type Removal = { ok: boolean; error: string | null; deleted: Record<string, number> | null };

async function call<T>(what: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/host-data${what}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}
export const fetchHostData = () => call<HostInfo>('');
export const previewFolder = (folder: string) => call<FolderPreview>('/ignore/preview', { folder });
export const ignoreFolder = (folder: string) => call<HostInfo>('/ignore', { folder });
export const unignoreFolder = (folder: string) => call<HostInfo>('/unignore', { folder });
export const removeHostData = (host: string) => call<Removal>('/remove', { host });

// The palette and the home's menu ask for a part of the Sync page; the page
// answers once it has loaded, and clears it.
export type HostPart = 'ignored' | 'remove';
export const hostAsk = $state<{ part: HostPart | null }>({ part: null });

export const HOST_ENTRIES: [HostPart, string][] = [
  ['ignored', 'Ignored exercise folders'],
  ['remove', "Unsync and remove this host's exercise data from cloud"],
];
