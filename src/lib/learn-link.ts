// The address of a focus session's own page: #focus=<id>. It holds the id, so a
// rename keeps the link working, and it is built without the query, so it never
// carries a sign-in token.
import { toClipboard } from './clipboard';
import { info } from './toasts.svelte';

export const focusHash = (id: string) => `#focus=${encodeURIComponent(id)}`;

/** The session an address names, or null. */
export function focusOfHash(hash: string): string | null {
  const raw = /^#focus=([^&]+)/.exec(hash)?.[1];
  if (!raw) return null;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

export const focusLink = (id: string) => `${location.origin}${location.pathname}${focusHash(id)}`;

/** Copies the link and says so. When the browser refuses, returns the link for the page to show. */
export async function copyFocusLink(id: string, title: string): Promise<string | null> {
  const link = focusLink(id);
  if (!(await toClipboard(link))) return link;
  const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  info(`Link copied: ${title}${local ? '. Works only on this computer.' : ''}`, { key: 'focus-link' });
  return null;
}
