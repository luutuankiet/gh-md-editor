// navigator.clipboard exists only in secure contexts (https / localhost).
// Permissive LAN binds are plain http, so fall back to the hidden-textarea
// execCommand path there.
//
// Returns whether the text reached the clipboard: outside a user gesture a
// browser may refuse both ways. `host` takes the hidden textarea; a modal
// dialog makes everything outside itself unfocusable, so it passes itself.
export async function toClipboard(text: string, host: HTMLElement = document.body): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  }
  const before = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  host.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* refused */ }
  ta.remove();
  if (before instanceof HTMLElement) before.focus({ preventScroll: true });
  return ok;
}
