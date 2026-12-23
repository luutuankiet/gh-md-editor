// Logged time for the pages that show many exercises at once. One request for all of them, to this
// server only, and again only after recorded time may have changed. The server adds it up.
import { exerciseNodeId } from './learning-graph';
import { fetchLoggedRows, type LoggedTime } from './exercises-home.svelte';
import { hours, hoursExact } from './hours';
import { pomodoro } from './pomodoro.svelte';

class Logged {
  #rows = $state.raw(new Map<string, LoggedTime>());
  /** `2026-12-23` → ms, on any item: the days of the Progress page. */
  days = $state.raw<Record<string, number>>({});
  #asOf = -1;

  /** Call in an `$effect`: loads now, and again when time is logged. */
  follow() {
    const asOf = pomodoro.hoursChanged;
    if (asOf === this.#asOf) return;
    this.#asOf = asOf;
    fetchLoggedRows().then((got) => {
      if (asOf !== this.#asOf) return;         // a later request is on its way
      this.#rows = new Map(got.rows.filter((r) => r.kind === 'exercise').map((r) => [r.id ?? '', r]));
      this.days = got.days ?? {};
    }).catch(() => { if (asOf === this.#asOf) this.#asOf = -1; });
  }

  /** By the Map's id, `ex:<folder>/<name>`. */
  of(id: string): LoggedTime | null { return this.#rows.get(id) ?? null; }
  ofExercise(topic: string, name: string): LoggedTime | null { return this.of(exerciseNodeId(topic, name)); }
}
export const logged = new Logged();

function day(ms: number): string {
  const at = new Date(ms), now = new Date();
  if (at.toDateString() === now.toDateString()) return 'today';
  return at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(at.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** `25 min logged`, or empty without time. */
export const loggedText = (ms: number) => { const text = hours(ms); return text && `${text} logged`; };
export const loggedTip = (item: LoggedTime) => `${hoursExact(item.ms)} on this exercise. First logged ${day(item.first)}, last logged ${day(item.last)}`;
