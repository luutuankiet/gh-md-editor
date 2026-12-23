// A small tooltip for a control whose label is not enough: <button use:tip={'Text'}>.
// Opens on hover after a short delay, on keyboard focus at once, and on a long
// press. Escape, leaving, scrolling or pressing closes it. An empty text shows nothing.
// Remove the control's own `title`, or both show. A disabled button gets no
// focus and so no tip: use aria-disabled there.
const HOVER_MS = 500;
const PRESS_MS = 500;
const MOVE_PX = 10;
const COLOURS = ['--ctl', '--fg', '--edge'];
let nextId = 0;

// Where a popover goes: centred under its control, above it when there is no
// room, and always inside the window. InfoTip uses this too.
export function placeTip(anchor: HTMLElement, pop?: HTMLElement): { left: number; top: number } {
  const r = anchor.getBoundingClientRect();
  const w = pop?.offsetWidth ?? Math.min(260, window.innerWidth - 16);
  const h = pop?.offsetHeight ?? 80;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8));
  const below = r.bottom + 6;
  return { left, top: below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 6) : below };
}

export function tip(node: HTMLElement, text: string | null | undefined) {
  let pop: HTMLDivElement | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let describedBy: string | null = null;
  let pressAt: { x: number; y: number } | null = null;
  let swallowClick = false;   // the click that ends a long press must not also run the control

  function show() {
    clearTimeout(timer);
    if (pop || !text || !node.isConnected) return;
    pop = document.createElement('div');
    pop.id = `tip-${++nextId}`;
    pop.setAttribute('role', 'tooltip');
    pop.textContent = text;
    // Outside the control's own box, so no scroll area cuts it off; inside an
    // open dialog, which would cover the page. The theme is copied from the control.
    const theme = getComputedStyle(node);
    for (const c of COLOURS) pop.style.setProperty(c, theme.getPropertyValue(c));
    Object.assign(pop.style, {
      position: 'fixed', left: '0', top: '0', zIndex: '1000', pointerEvents: 'none', boxSizing: 'border-box',
      width: 'max-content', maxWidth: 'min(260px, calc(100vw - 16px))', padding: '6px 9px',
      font: `12px/1.45 ${theme.fontFamily}`, whiteSpace: 'normal', overflowWrap: 'anywhere',
      background: 'var(--ctl, #2a2c2e)', color: 'var(--fg, #d0d0d0)', border: '1px solid var(--edge, #555)',
      borderRadius: '6px', boxShadow: '0 4px 16px rgb(0 0 0 / 0.3)',
    });
    (node.closest('dialog') ?? document.body).append(pop);
    const at = placeTip(node, pop);
    pop.style.left = `${at.left}px`;
    pop.style.top = `${at.top}px`;
    describedBy = node.getAttribute('aria-describedby');
    node.setAttribute('aria-describedby', describedBy ? `${describedBy} ${pop.id}` : pop.id);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('pointerdown', hide, true);
  }
  function hide() {
    clearTimeout(timer);
    if (!pop) return;
    pop.remove();
    pop = null;
    if (describedBy === null) node.removeAttribute('aria-describedby');
    else node.setAttribute('aria-describedby', describedBy);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', hide, true);
    window.removeEventListener('resize', hide);
    window.removeEventListener('pointerdown', hide, true);
  }
  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    hide();
    // The first Escape closes the tip, not the panel around it. With the focus
    // elsewhere (a terminal, say) the key still belongs to what has the focus.
    if (node.contains(document.activeElement)) { e.preventDefault(); e.stopPropagation(); }
  }
  function wait(ms: number) { clearTimeout(timer); timer = setTimeout(show, ms); }

  const on: Partial<Record<keyof HTMLElementEventMap, (e: any) => void>> = {
    pointerenter: (e: PointerEvent) => { if (e.pointerType !== 'touch') wait(HOVER_MS); },
    pointerleave: (e: PointerEvent) => { if (e.pointerType !== 'touch') hide(); },
    pointerdown: (e: PointerEvent) => {
      hide();
      swallowClick = false;
      if (e.pointerType !== 'touch') return;
      pressAt = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => { show(); swallowClick = !!pop; }, PRESS_MS);
    },
    pointermove: (e: PointerEvent) => {
      if (pressAt && Math.hypot(e.clientX - pressAt.x, e.clientY - pressAt.y) > MOVE_PX) { pressAt = null; clearTimeout(timer); }
    },
    pointerup: () => { if (pressAt) clearTimeout(timer); pressAt = null; },
    pointercancel: () => { if (pressAt) clearTimeout(timer); pressAt = null; },
    focusin: (e: FocusEvent) => { if ((e.target as HTMLElement).matches(':focus-visible')) show(); },
    focusout: hide,
  };
  const onClick = (e: MouseEvent) => {
    if (swallowClick) { swallowClick = false; e.preventDefault(); e.stopImmediatePropagation(); }
  };
  for (const [k, f] of Object.entries(on)) node.addEventListener(k, f);
  node.addEventListener('click', onClick, true);

  return {
    update(next: string | null | undefined) {
      text = next;
      if (!text) hide();
      else if (pop) pop.textContent = text;
    },
    destroy() {
      hide();
      for (const [k, f] of Object.entries(on)) node.removeEventListener(k, f);
      node.removeEventListener('click', onClick, true);
    },
  };
}
