// One bottom-right notification stack for the whole IDE, as VS Code has:
// progress (spinner, elapsed seconds, Cancel), error (with actions such as
// "Show logs"), choice (resolves to the clicked label) and plain info.
// ToastStack.svelte renders it; it is loaded only once a toast exists, so an
// idle IDE pays for this file alone.
//
// Cancel contract: progress() hands its job an AbortSignal. Pass it to fetch;
// the server aborts a request whose connection closes (requestSignal in
// server/index.mjs), so Cancel stops the server-side work, not just the toast.

export type ToastKind = 'progress' | 'error' | 'info' | 'choice';
export interface ToastAction { label: string; run?: () => void }
export interface Toast {
  id: number;
  key?: string;
  kind: ToastKind;
  title: string;
  started: number;
  actions: ToastAction[];
  // What closing it means: abort the job (progress), resolve null (choice).
  close?: () => void;
}

const MAX = 5;
let seq = 0;
let tick: ReturnType<typeof setInterval> | undefined;
export const toastState = $state<{ list: Toast[]; now: number }>({ list: [], now: Date.now() });

// The elapsed-seconds clock runs only while a progress toast is visible.
function clock() {
  const need = toastState.list.some((t) => t.kind === 'progress');
  if (need && !tick) tick = setInterval(() => { toastState.now = Date.now(); }, 1000);
  if (!need && tick) { clearInterval(tick); tick = undefined; }
}

function push(t: Omit<Toast, 'id' | 'started'>): number {
  if (t.key) for (const o of toastState.list.filter((x) => x.key === t.key)) dismiss(o.id);
  const id = ++seq;
  toastState.now = Date.now();
  toastState.list.push({ ...t, id, started: toastState.now });
  // Oldest non-progress toasts give way first; a running job never vanishes.
  while (toastState.list.length > MAX) {
    const old = toastState.list.find((x) => x.kind !== 'progress') ?? toastState.list[0];
    dismiss(old.id);
  }
  clock();
  return id;
}

/** Remove a toast; closing a progress toast cancels its job, a choice resolves null. */
export function dismiss(id: number) {
  const i = toastState.list.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [t] = toastState.list.splice(i, 1);
  clock();
  t.close?.();
}

/** Run a job; a toast appears only if it is still running after `delay` ms. */
export function progress<T>(title: string, run: (signal: AbortSignal) => Promise<T>, opts: { key?: string; delay?: number } = {}): Promise<T> {
  const ctl = new AbortController();
  let id = 0;
  const timer = setTimeout(() => {
    id = push({ kind: 'progress', key: opts.key, title, actions: [], close: () => ctl.abort() });
  }, opts.delay ?? 300);
  return run(ctl.signal).finally(() => {
    clearTimeout(timer);
    const t = toastState.list.find((x) => x.id === id);
    if (t) { t.close = undefined; dismiss(id); }
  });
}

export function error(title: string, actions: ToastAction[] = [], opts: { key?: string } = {}): number {
  return push({ kind: 'error', key: opts.key, title, actions });
}

export function info(title: string, opts: { key?: string; timeout?: number } = {}): number {
  const id = push({ kind: 'info', key: opts.key, title, actions: [] });
  setTimeout(() => dismiss(id), opts.timeout ?? 4000);
  return id;
}

// An abort of `signal` withdraws the question (resolves null).
export function choice(title: string, options: string[], opts: { key?: string; signal?: AbortSignal } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const end = (v: string | null) => { if (!done) { done = true; resolve(v); } };
    const id = push({
      kind: 'choice',
      key: opts.key,
      title,
      actions: options.map((label) => ({ label, run: () => end(label) })),
      close: () => end(null),
    });
    opts.signal?.addEventListener('abort', () => dismiss(id), { once: true });
  });
}

if (import.meta.env.DEV) (globalThis as Record<string, unknown>).__gmdToasts = { progress, error, info, choice, dismiss, toastState };
