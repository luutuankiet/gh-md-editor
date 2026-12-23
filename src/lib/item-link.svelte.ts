// Copies the address of an item. The link holds ids only, never the query, so
// it carries no sign-in token. When the browser refuses, the page shows it.
import { toClipboard } from './clipboard';
import { itemHash, type ItemView } from './learn-link';
import { info } from './toasts.svelte';

/** The link the browser refused to copy, until it is closed. */
export const refused = $state({ link: '' });

export async function copyItemLink(view: ItemView, id: string, title: string) {
  const place = id.startsWith('roadmap:') ? { roadmap: id.slice(8) } : { at: id };
  const link = `${location.origin}${location.pathname}${itemHash(view, place)}`;
  refused.link = '';
  if (!(await toClipboard(link))) { refused.link = link; return; }
  const local = /^(localhost|127\.|\[::1\])/.test(location.hostname);
  info(`Link copied: ${title}${local ? '. Works only on this computer.' : ''}`, { key: 'item-link' });
}
