// The card in the bottom-right corner for text a program wants on the clipboard.
// A browser only lets a page copy during a user gesture, and over plain http
// Firefox wants that gesture to be happening right now, so when the copy is
// refused the card stays up and a click on it is the gesture.
import { toClipboard } from './clipboard';

let card: HTMLButtonElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let live: HTMLElement | null = null;

// Screen readers only read changes inside a live region that already exists.
function announce(message: string): void {
  if (!live) {
    live = document.createElement('div');
    live.setAttribute('role', 'status');
    live.style.cssText = 'position:fixed;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)';
    document.body.append(live);
  }
  const region = live;
  region.textContent = '';
  setTimeout(() => { region.textContent = message; }, 100);
}

function show(title: string, preview: string, ms: number, onclick?: () => void): void {
  clearTimeout(timer);
  card?.remove();
  const el = document.createElement('button');
  el.type = 'button';
  el.dataset.clipCard = '';
  el.style.cssText = 'position:fixed;right:16px;bottom:calc(36px + var(--guide-height, 0px));z-index:10000;max-width:min(340px,calc(100vw - 32px));'
    + 'padding:10px 14px;text-align:left;font:12px/1.45 system-ui,sans-serif;color:#e6e6e6;background:#252526;'
    + 'border:1px solid #e58520;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.5);cursor:pointer';
  const head = document.createElement('div');
  head.textContent = title;
  head.style.fontWeight = '600';
  el.append(head);
  if (preview) {
    const body = document.createElement('div');
    body.textContent = preview.trim().replace(/\s+/g, ' ').slice(0, 80);
    body.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#a0a0a0';
    el.append(body);
    el.title = preview.slice(0, 1000);
  }
  // Focus stays where it was, usually the chat's prompt.
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('click', () => (onclick ? onclick() : hide()));
  // It does not go away under the pointer or while it has the keyboard.
  const hold = () => clearTimeout(timer);
  const release = () => { if (card === el) { clearTimeout(timer); timer = setTimeout(hide, ms); } };
  el.addEventListener('mouseenter', hold);
  el.addEventListener('focus', hold);
  el.addEventListener('mouseleave', release);
  el.addEventListener('blur', release);
  document.body.append(el);
  card = el;
  announce(title);
  timer = setTimeout(hide, ms);
}

function hide(): void {
  clearTimeout(timer);
  card?.remove();
  card = null;
}

const size = (text: string) => `${text.length.toLocaleString()} character${text.length === 1 ? '' : 's'}`;

/** A short message in the same place. */
export const note = (message: string): void => show(message, '', 6000);

/** Copies `text`, or offers it on a card to tap when the browser refuses. `warning` is shown on the same card. */
export async function offerCopy(text: string, warning = ''): Promise<void> {
  const tail = warning && `. ${warning}`;
  if (!text) return;
  if (document.hasFocus() && await toClipboard(text)) { show(`Copied ${size(text)}${tail}`, text, warning ? 6000 : 1800); return; }
  show(`${size(text)}, tap to copy${tail}`, text, 12_000, () => {
    void toClipboard(text).then((ok) => {
      if (ok) show(`Copied ${size(text)}${tail}`, text, warning ? 6000 : 1500);
      else show('The browser refused the copy. Use "Show screen text" instead.', '', 6000);
    });
  });
}
