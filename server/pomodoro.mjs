// The rules of the pomodoro timer. Pure: no files, no clock, no network.
//
// A block is one timer: {kind, planned, tz, events, parts, end, how}, under the key
// `<UTC year of start>-<16 hex>`. `events` is what happened and the only thing hosts have to
// agree on; `parts`, `end` and `how` are worked out from it, here, every time. So a block
// ends at its planned end with no process running, and hosts that join their events agree.
//
//   event  {id, at, do, host, clock, ...}   `clock`: the correction in `at`, null when unknown
//     start    {object, session}            assign  {object, session}
//     pause, continue, end                  move    {assign: id of the assign event}
//     length   {by: 300000 | -300000}       correct {parts: the whole new list; [] = deleted}
//   object {kind, id, name}; kind and id are null for time without an item
//   part   {kind, id, name, start, end, ms, session}
//   how    finished | ended | replaced | left paused | by hand; null while open
//
// Times are UTC milliseconds. Blocks are never changed in place: results are remembered by object.

const MIN = 60_000;
export const STEP_MS = 5 * MIN;
export const PAUSE_ENDS_MS = 12 * 60 * MIN;
export const LENGTHS = {
  focus: { min: 5 * MIN, max: 180 * MIN, first: 25 * MIN },
  break: { min: MIN, max: 60 * MIN, first: 5 * MIN },
};
export const OBJECT_KINDS = ['exercise', 'set', 'topic', 'skill', 'area', 'domain', 'roadmap', 'session'];
const MAX_PART_MS = 240 * MIN;
const MAX_EVENTS = 2000;
const MAX_PARTS = 2000;
const CLOCK_JITTER_MS = 2000; // the service tells its time in whole seconds

export class Refused extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isTime = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 8.64e15;

// The same text for the same value, whatever the order of its keys.
export function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'null';
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}`;
}

// ---------- checking

export const isBlockKey = (key) => /^\d{4}-[0-9a-f]{16}$/.test(key);

export function objectProblem(o) {
  if (!isObject(o)) return 'the item must be {kind, id, name}';
  if (o.kind === null && o.id === null) return null;
  if (!OBJECT_KINDS.includes(o.kind)) return `the item's kind must be one of ${OBJECT_KINDS.join(', ')}`;
  if (!isText(o.id, 500)) return 'the item needs an id of at most 500 characters';
  return isText(o.name, 300) ? null : 'the item needs a name of at most 300 characters';
}

const isSession = (s) => s === null || isText(s, 80);

export function lengthProblem(kind, ms) {
  const { min, max } = LENGTHS[kind];
  return Number.isSafeInteger(ms) && ms >= min && ms <= max ? null : `the length must be ${min / MIN} to ${max / MIN} minutes`;
}

const isPart = (p) => isObject(p) && !objectProblem(p) && isSession(p.session) && isTime(p.start) && isTime(p.end) && p.start <= p.end
  && Number.isSafeInteger(p.ms) && p.ms > 0 && p.ms <= MAX_PART_MS;

const FIELDS = {
  start: (e) => !objectProblem(e.object) && isSession(e.session),
  assign: (e) => !objectProblem(e.object) && isSession(e.session),
  pause: () => true,
  continue: () => true,
  end: () => true,
  length: (e) => Math.abs(e.by) === STEP_MS,
  move: (e) => isText(e.assign, 80),
  correct: (e) => Array.isArray(e.parts) && e.parts.length <= MAX_PARTS && e.parts.every(isPart),
};

// An action this version does not know is a newer one's: kept, and without effect here.
const eventProblem = (e) => (!isObject(e) || !isText(e.id, 80) || !isTime(e.at) || !isText(e.do, 40) || !isText(e.host, 100)
  || !(e.clock === null || Number.isSafeInteger(e.clock)) || (Object.hasOwn(FIELDS, e.do) && !FIELDS[e.do](e)) ? 'has a bad event' : null);

const checked = new WeakMap();

// → what is wrong with a stored or received block, or null.
export function blockProblem(v) {
  if (!isObject(v)) return 'is not an object';
  if (!checked.has(v)) checked.set(v, findProblem(v));
  return checked.get(v);
}

function findProblem(v) {
  if (!Object.hasOwn(LENGTHS, v.kind)) return 'has an unknown kind';
  if (lengthProblem(v.kind, v.planned)) return 'has a bad length';
  if (!Number.isInteger(v.tz) || v.tz < -720 || v.tz > 840) return 'has a bad time zone';
  if (!Array.isArray(v.events) || v.events.length > MAX_EVENTS) return 'has no usable list of events';
  if (v.events.some(eventProblem)) return 'has a bad event';
  if (new Set(v.events.map((e) => e.id)).size !== v.events.length) return 'has the same event twice';
  return v.events.some((e) => e.do === 'start' || e.do === 'correct') ? null : 'never starts';
}

// ---------- from events to parts

const byTime = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sorted = (events) => [...events].sort(byTime);
const lastAt = (v) => v.events.reduce((last, e) => Math.max(last, e.at), 0);

const starts = new WeakMap();
export function startOf(v) {
  if (!starts.has(v)) starts.set(v, sorted(v.events).find((e) => e.do === 'start')?.at ?? null);
  return starts.get(v);
}

// Plays the events of one block. `nextStart` is when the next block began, or null.
// `now` only decides whether a planned end or a long pause has been reached.
function play(v, now, nextStart) {
  const events = sorted(v.events);
  const correction = events.findLast((e) => e.do === 'correct');
  const s = { state: 'ready', planned: v.planned, ran: 0, start: null, host: null, since: null, pausedAt: null, object: null, session: null, end: null, how: null };
  const parts = [];
  // One stretch per assignment, so that `move` finds what was recorded just before one.
  const stretches = [];

  const closePart = (at) => {
    if (at > s.since) parts.push({ stretch: stretches.length - 1, object: s.object, session: s.session, start: s.since, end: at });
    s.ran += at - s.since;
    s.since = null;
  };
  const endBlock = (at, how) => {
    if (s.state === 'running') closePart(at);
    Object.assign(s, { state: 'ended', end: at, how });
  };
  // What the clock alone does up to `at`.
  const passTime = (at) => {
    if (s.state === 'running' && s.since + s.planned - s.ran <= at) endBlock(s.since + s.planned - s.ran, 'finished');
    else if (s.state === 'paused' && s.pausedAt + PAUSE_ENDS_MS <= at) endBlock(s.pausedAt, 'left paused');
  };
  const take = (e) => {
    s.object = e.object;
    s.session = e.session;
    stretches.push({ id: e.id, object: e.object, session: e.session });
  };
  const on = {
    start(e) {
      if (s.state !== 'ready') return;
      Object.assign(s, { state: 'running', start: e.at, host: e.host, since: e.at });
      take(e);
    },
    pause(e) {
      if (s.state !== 'running') return;
      closePart(e.at);
      Object.assign(s, { state: 'paused', pausedAt: e.at });
    },
    continue(e) {
      if (s.state === 'paused') Object.assign(s, { state: 'running', since: e.at, pausedAt: null });
    },
    assign(e) {
      if (s.state === 'ready') return;
      if (s.state === 'running') { closePart(e.at); s.since = e.at; }
      take(e);
    },
    move(e) {
      const to = stretches.findIndex((x, i) => i > 0 && x.id === e.assign);
      if (to < 0) return;
      for (const p of parts) if (p.stretch === to - 1) Object.assign(p, { object: stretches[to].object, session: stretches[to].session });
    },
    length(e) {
      if (s.state === 'ready') return;
      if (e.by < 0 ? leftAt(s, e.at) > STEP_MS : s.planned + e.by <= LENGTHS[v.kind].max) s.planned += e.by;
    },
    end(e) { if (s.state !== 'ready') endBlock(e.at, 'ended'); },
  };

  for (const e of events) {
    if (!Object.hasOwn(on, e.do)) continue;
    if (s.state !== 'ready' && nextStart !== null && e.at >= nextStart) break;
    passTime(e.at);
    if (s.state === 'ended') break;
    on[e.do](e);
  }
  if (s.state !== 'ready' && s.state !== 'ended') {
    // A corrected block is final, so it must not go on changing with the clock.
    passTime(nextStart ?? (correction ? correction.at : now));
    if (s.state !== 'ended' && nextStart !== null) endBlock(nextStart, 'replaced');
  }
  let result = parts.map((p) => ({ kind: p.object.kind, id: p.object.id, name: p.object.name ?? null, start: p.start, end: p.end, ms: p.end - p.start, session: p.session }));
  if (correction) {
    result = correction.parts;
    const end = s.end ?? (s.start === null && result.length > 0 ? Math.max(...result.map((p) => p.end)) : correction.at);
    Object.assign(s, { state: 'ended', end, how: 'by hand' });
  }
  return { ...s, parts: result };
}

const leftAt = (s, at) => Math.max(0, s.planned - s.ran - (s.since === null ? 0 : Math.max(0, at - s.since)));

const PART_FIELDS = ['kind', 'id', 'name', 'start', 'end', 'ms', 'session'];
const sameParts = (a, b) => a === b || (Array.isArray(a) && a.length === b.length && a.every((p, i) => isObject(p) && PART_FIELDS.every((f) => p[f] === b[i][f])));

const rebuilt = new WeakMap(); // ended blocks only: nothing but a new neighbour changes them

function rebuild(v, now, nextStart) {
  const known = rebuilt.get(v);
  if (known && known.nextStart === nextStart) return known.block;
  const { parts, end, how } = play(v, now, nextStart);
  const same = v.end === end && v.how === how && sameParts(v.parts, parts);
  const block = same ? v : { ...v, parts, end, how };
  if (end !== null) {
    rebuilt.set(v, { nextStart, block });
    rebuilt.set(block, { nextStart, block });
  }
  return block;
}

// {key: block} → the same with `parts`, `end` and `how` worked out. A block that is already
// right comes back as the same object. Give it all blocks: a start closes the block before it.
export function partsOf(blocks, now) {
  const rows = Object.entries(blocks).map(([key, v]) => ({ key, v, start: startOf(v), nextStart: null }));
  const order = rows.filter((row) => row.start !== null).sort((a, b) => a.start - b.start || (a.key < b.key ? -1 : 1));
  for (let i = 1; i < order.length; i++) order[i - 1].nextStart = order[i].start;
  return Object.fromEntries(rows.map((row) => [row.key, rebuild(row.v, now, row.nextStart)]));
}

// The block started last, as a page shows it, or null. Takes what partsOf returned.
// `nextChange`: when it will change by itself, or null.
export function currentTimer(blocks, now) {
  let key = null;
  for (const k of Object.keys(blocks)) {
    const at = startOf(blocks[k]);
    if (at !== null && (key === null || at > startOf(blocks[key]) || (at === startOf(blocks[key]) && k > key))) key = k;
  }
  return key === null ? null : timerView(key, blocks[key], now);
}

function timerView(key, v, now) {
  const s = play(v, now, null);
  const left = s.state === 'ended' ? 0 : leftAt(s, now);
  const open = s.state !== 'ended';
  const endsAt = s.state === 'running' ? s.since + s.planned - s.ran : null;
  return {
    key, kind: v.kind, state: s.state, how: s.how, host: s.host, object: s.object, session: s.session,
    start: s.start, end: s.end, pausedAt: open ? s.pausedAt : null, endsAt,
    nextChange: endsAt ?? (s.state === 'paused' ? s.pausedAt + PAUSE_ENDS_MS : null),
    planned: s.planned, left, ran: open ? s.planned - left : s.ran,
    logged: v.kind === 'focus' ? s.parts.reduce((sum, p) => sum + p.ms, 0) : 0,
    canShorten: open && left > STEP_MS, canLengthen: open && s.planned + STEP_MS <= LENGTHS[v.kind].max,
  };
}

// ---------- what a reader does

// Turns one action into an event. Takes what partsOf returned; → {key, block, event}, with
// `event` null when there is nothing to do, or throws Refused.
//   action {do: 'start', planned, tz, object, session}
//          {do: 'pause' | 'continue' | 'end' | 'delete', key}   {do: 'length', key, by}
//   ctx    {now, host, clock, id, newKey}: `now` is already corrected; `id` names the event,
//          so an action sent again with the same id counts once
export function decide(blocks, action, ctx) {
  const { now, host, clock, id } = ctx;
  if (!isObject(action)) throw new Refused(400, 'the action must be an object');
  if (!isText(id, 80)) throw new Refused(400, 'the action has a bad id');
  const done = Object.keys(blocks).find((key) => blocks[key].events.some((e) => e.id === id));
  if (done) return { key: done, block: blocks[done], event: null };
  if (action.do === 'start') return decideStart(blocks, action, ctx);

  if (!['pause', 'continue', 'end', 'length', 'delete'].includes(action.do)) throw new Refused(400, 'unknown timer action');
  const { key } = action;
  if (typeof key !== 'string' || !Object.hasOwn(blocks, key)) throw new Refused(404, 'this timer is not known here');
  const block = blocks[key];
  if (block.events.length >= MAX_EVENTS) throw new Refused(409, 'this timer has too many changes');
  // Always after what the reader saw, even when that came from a host with a fast clock.
  const at = Math.max(now, lastAt(block) + 1);
  const add = (fields) => {
    const event = { id, at, ...fields, host, clock };
    return { key, block: { ...block, events: [...block.events, event] }, event };
  };
  const nothing = { key, block, event: null };
  const state = block.end !== null ? 'ended' : play(block, at, null).state;

  if (action.do === 'delete') {
    if (state !== 'ended') throw new Refused(409, 'end the timer before you delete it');
    return block.how === 'by hand' && block.parts.length === 0 ? nothing : add({ do: 'correct', parts: [] });
  }
  if (action.do === 'length') {
    if (Math.abs(action.by) !== STEP_MS) throw new Refused(400, 'the length changes by 5 minutes');
    if (state === 'ended') throw new Refused(409, 'the timer has ended');
    const view = timerView(key, block, at);
    if (action.by < 0 && !view.canShorten) throw new Refused(409, 'Less than 5 min left. Use End');
    if (action.by > 0 && !view.canLengthen) throw new Refused(409, block.kind === 'focus' ? '3 h is the longest' : '1 h is the longest');
    return add({ do: 'length', by: action.by });
  }
  const useful = { pause: ['running'], continue: ['paused'], end: ['running', 'paused'] }[action.do];
  return useful.includes(state) ? add({ do: action.do }) : nothing;
}

function decideStart(blocks, action, { now, host, clock, id, newKey }) {
  const { planned = LENGTHS.focus.first, tz = 0, object = { kind: null, id: null, name: null }, session = null } = action;
  const wrong = lengthProblem('focus', planned) ?? objectProblem(object) ?? (isSession(session) ? null : 'the session must be an id or null');
  if (wrong) throw new Refused(400, wrong);
  // After the last block's events, or a block from a host with a fast clock would close this one.
  const last = currentTimer(blocks, now);
  const at = last ? Math.max(now, lastAt(blocks[last.key]) + 1) : now;
  const event = { id, at, do: 'start', object: { kind: object.kind, id: object.id, name: object.name ?? null }, session, host, clock };
  const block = { kind: 'focus', planned, tz, events: [event], parts: [], end: null, how: null };
  const bad = blockProblem(block);
  if (bad) throw new Refused(400, `the timer ${bad}`);
  return { key: `${new Date(at).getUTCFullYear()}-${newKey}`, block, event };
}

// ---------- two hosts

const facts = ({ kind, planned, tz, events }) => canon([kind, planned, tz, sorted(events)]);

// Whether two copies say the same. `parts` are left out: they follow from the rest, and two
// hosts may pass a planned end a moment apart.
export const sameFacts = (a, b) => a === b || facts(a) === facts(b);

// All events of both. For a different copy of one event any fixed choice will do, as long as
// every host makes the same one. The result needs partsOf.
export function joinBlocks(a, b) {
  if (sameFacts(a, b)) return a;
  const pick = (x, y) => (canon(x) >= canon(y) ? x : y);
  const events = new Map(a.events.map((e) => [e.id, e]));
  for (const e of b.events) events.set(e.id, events.has(e.id) ? pick(events.get(e.id), e) : e);
  const head = pick([a.kind, a.planned, a.tz], [b.kind, b.planned, b.tz]);
  return { ...a, kind: head[0], planned: head[1], tz: head[2], events: sorted([...events.values()]), parts: [], end: null, how: null };
}

// Moves the events in `ids`, which no other host has seen, to the correction `offset`.
export function shiftClock(v, ids, offset) {
  if (!v.events.some((e) => ids.has(e.id) && e.clock !== offset)) return v;
  let before = -1;
  const events = sorted(v.events).map((e) => {
    let next = e;
    if (ids.has(e.id)) {
      const by = offset - (e.clock ?? 0);
      const moved = Math.abs(by) < CLOCK_JITTER_MS ? e.at : e.at + by;
      next = { ...e, at: Math.max(moved, before + 1), clock: offset };
    }
    before = next.at;
    return next;
  });
  return { ...v, events };
}
