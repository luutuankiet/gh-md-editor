// Types for exercise-address.mjs (imported by the page from src/).
export type LinkItem = { path?: string; project?: string; repo?: string | null; inHome?: boolean; repoMissing?: boolean };
export function exerciseQuery(dir: string, opts?: { full?: boolean; item?: LinkItem | null }): string;
export function titleLink(title: string, url?: string | null): string;
export function remoteHref(e: { path: string; project?: string | null }, openUrl: string): string;
