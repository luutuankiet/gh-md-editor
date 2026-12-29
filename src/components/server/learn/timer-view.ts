// What the timer pieces are given, and how they write it. Plain data: nothing here asks the
// server or reads a clock. Times are UTC milliseconds, lengths are milliseconds.

import type { TimerIconName } from './TimerIcon.svelte';

export const STEP_MS = 5 * 60_000;
export const LONGEST_MS = 180 * 60_000;

/** Where the item can be opened from this page. */
export type TimerPlace =
  | { at: 'here'; href: string }
  | { at: 'host'; href: string; host: string }  // on another host, which may be switched off
  | { at: 'down'; href: string; host: string }  // on another host that does not answer; its row here offers to do it
  | { at: 'no-address'; host: string }          // on another host that has no address to link to
  | { at: 'coming' }                            // known, but not synced to this host yet
  | { at: 'gone' }                              // on no host any more
  | { at: 'looking' };                          // the lists have not loaded yet: say nothing

/** `null` where a timer has no item. `name` is the last known one. */
export type TimerItem = {
  icon: TimerIconName;
  name: string;
  color: string | null;                         // of its domain; null draws it dim
  place: TimerPlace;
};

export type TimerView = {
  state: 'ready' | 'running' | 'paused' | 'finished';
  item: TimerItem | null;
  planned: number;
  left: number;                                 // read unless running; then `endsAt` counts
  start: number | null;
  endsAt: number | null;                        // null unless running
  pausedAt: number | null;
  logged: number;                               // read when finished
  startedOn: string | null;                     // another host; '' when its name is unknown
  synced: boolean;                              // false: saved here only
  connected: boolean;                           // false: this page cannot reach its server
};

/** The two switches in the menu. `notifyOff` says why notifications cannot be used here. */
export type TimerSwitches = { popUp: boolean; notify: boolean; notifyOff: string | null };

export const itemName = (t: TimerView) => t.item?.name ?? 'Not assigned';
export const itemIcon = (t: TimerView): TimerIconName => t.item?.icon ?? 'not-assigned';
export const itemInk = (t: TimerView) => t.item?.color ?? 'var(--dim, #a0a0a0)';
/** The running bar: without a domain colour it takes the accent, so that it differs from a paused one. */
export const barInk = (t: TimerView) => t.item?.color ?? 'var(--accent, #58a6ff)';
export const hostName = (host: string) => host || 'another host';

/** The link and its label, or null where there is nothing to open. */
export function openLink(t: TimerView): { href: string; label: string; away: boolean } | null {
  const place = t.item?.place;
  if (place?.at === 'here') return { href: place.href, label: `Open ${itemName(t)}`, away: false };
  if (place?.at === 'down') return { href: place.href, label: `${hostName(place.host)} is not answering. Do it here`, away: false };
  if (place?.at === 'host') return { href: place.href, label: `Open on ${hostName(place.host)}`, away: true };
  return null;
}

/** Why there is no link, in words, or ''. */
export function placeNote(t: TimerView): string {
  const place = t.item?.place;
  if (place?.at === 'gone') return 'No longer found';
  if (place?.at === 'coming') return 'Not on this host yet';
  if (place?.at !== 'no-address') return '';
  return `This exercise is on ${hostName(place.host)}. Set its Open URL in Sync settings there to get a link.`;
}

export function leftOf(t: TimerView, now: number): number {
  const left = t.state === 'running' && t.endsAt !== null ? t.endsAt - now : t.left;
  return Math.min(t.planned, Math.max(0, left));
}

/** 0 to 1. */
export const doneOf = (t: TimerView, now: number) => (t.planned > 0 ? 1 - leftOf(t, now) / t.planned : 0);
export const percentOf = (t: TimerView, now: number) => Math.floor(100 * doneOf(t, now) + 1e-6);

export function progressWords(t: TimerView, now: number): string {
  const minutes = Math.ceil(leftOf(t, now) / 60_000);
  return `${percentOf(t, now)} percent, ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left`;
}

/** `15:30`, `1:05:00`. Rounded up, so that a new timer starts at its full length. */
export function countdown(ms: number): string {
  const all = Math.ceil(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(all / 3600);
  const min = Math.floor(all / 60) % 60;
  return h ? `${h}:${two(min)}:${two(all % 60)}` : `${min}:${two(all % 60)}`;
}

const wall = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
/** `9:04 PM`, in this browser's time zone. */
export const wallTime = (at: number) => wall.format(at);
