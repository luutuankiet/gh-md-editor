// When the timer shows itself: the pop-up for news, and the nudge for a finish. Rules only:
// no clock, no page and no storage are read here, so each rule can be checked on its own.

export const SHOW_MS = 8000;                 // how long a pop-up or the wide form stays
export const FRESH_MS = 30_000;              // a start or a notification older than this is old news
export const NUDGE_LATE_MS = 10 * 60_000;    // a hidden tab still plays the nudge this long after

export type TimerNews = { what: 'start' | 'finish'; key: string; at: number; host: string | null };
export type PageNow = {
  typing: boolean;         // the reader is typing in this page
  overlayOpen: boolean;    // a dialog, a menu or the full form is open
};

/** `box` opens the pop-up, `wide` widens the compact form, `none` leaves the page alone. */
export function showFor(news: TimerNews, now: number, page: PageNow, opts: { own: boolean; popUp: boolean }): 'box' | 'wide' | 'none' {
  const tooOld = now - news.at > (news.what === 'start' ? FRESH_MS : NUDGE_LATE_MS);
  if (tooOld || !opts.popUp || (news.what === 'start' && opts.own)) return 'none';
  if (page.typing) return 'wide';
  return page.overlayOpen ? 'none' : 'box';
}

export type Finish = { key: string; at: number; natural: boolean };

/** `wait`: the tab is hidden, so ask again when it is seen. */
export function nudgeFor(finish: Finish, now: number, page: { hidden: boolean; sawItRun: boolean; lastNudged: string | null; current: string | null }): 'play' | 'wait' | 'none' {
  if (!finish.natural || !page.sawItRun || page.lastNudged === finish.key) return 'none';
  if (page.current !== finish.key || now - finish.at > NUDGE_LATE_MS) return 'none';
  return page.hidden ? 'wait' : 'play';
}

/** Keys pressed in this element are text: the editor, the terminal, a field or an embedded page. */
export function takesText(el: Element | null): boolean {
  let at = el;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  return !!at?.closest('input, textarea, iframe, [contenteditable]:not([contenteditable="false"])');
}
export const readerTyping = (doc: Document) => doc.hasFocus() && takesText(doc.activeElement);
/** In front of the tab's own title while a timer counts. Whole minutes, rounded up: browsers slow a
 *  hidden tab to about one update a minute, so seconds there would look stuck. */
export const leftTitle = (state: 'running' | 'paused', left: number) =>
  `${state === 'paused' ? 'Paused ' : ''}${Math.max(1, Math.ceil(left / 60_000))} min`;
export const doneTitle = (name: string | null) => `Done: ${name ?? 'timer'}`;
/** False for the pointermove a browser sends when the page moves under a resting mouse. */
export const readerActed = (e: Event) => e.type !== 'pointermove' || !!((e as PointerEvent).movementX || (e as PointerEvent).movementY);
