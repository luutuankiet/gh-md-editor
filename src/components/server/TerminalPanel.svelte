<script lang="ts">
  import { untrack } from 'svelte';
  import TerminalView from './TerminalView.svelte';
  import ScreenTextDialog from './ScreenTextDialog.svelte';
  import { note, offerCopy } from '../../lib/clip-card';
  import { labelSuffix } from '../../lib/keybindings.svelte';
  import { termWraps, toggleTermWrap } from '../../lib/term-wrap.svelte';
  import { setting, writeUserSetting } from '../../lib/settings-schema.svelte';

  // Multi-terminal container, VS Code integrated-terminal model: the server
  // owns N shell sessions, this panel lists them, spawns, kills and switches.
  // Every session's xterm stays mounted (CSS-hidden) so switching costs
  // nothing and running output keeps streaming in the background.
  let { visible = true, ns = '', autoSpawn = true, label = 'Terminal', activeId = $bindable(null), onnew, onchange, exerciseDir = null, exerciseKnown }: {
    // The exercise in front: a new shell starts there unless a folder was asked for.
    exerciseDir?: string | null;
    // Settles when `exerciseDir` can be trusted after a page load.
    exerciseKnown?: Promise<unknown>;
    // The session on screen.
    activeId?: string | null;
    // What the New button does, when that is not starting a session at once.
    onnew?: () => void;
    // The set of sessions changed: one started, ended or was adopted.
    onchange?: () => void;
    visible?: boolean;
    // 'chat' keeps chat sessions out of the plain terminal list, and back.
    ns?: string;
    autoSpawn?: boolean;
    label?: string;
  } = $props();

  // Outside an exercise, shells start in the workspace the session is anchored
  // to, not the server's launch directory — same anchor the explorer and git panel read.
  const folder = new URLSearchParams(location.search).get('folder') ?? '';

  type Term = { id: string; title: string; pid: number; cwd?: string; workspace?: string; resume?: string | null; mode?: 'tmux' | 'direct'; name?: string; state?: string };

  let terms = $state<Term[]>([]);
  let error = $state<string | null>(null);
  let booted = $state(false);

  const leafOf = (p: string) => {
    const t = p.replace(/\/+$/, '');
    const i = t.lastIndexOf('/');
    return i === -1 ? t : t.slice(i + 1);
  };

  // Which shells belong to this window. The server's session registry is
  // process-wide and shared by every tab pointed at it, so a window has to
  // recognise its own: the anchor folder itself, or anything beneath it —
  // "open terminal here" on a subfolder is still this workspace. A window
  // anchored at the served root owns only shells born there, so it stays one
  // workspace among others instead of swallowing all of them.
  // A shell started in an exercise also carries the workspace that asked for it,
  // since the exercise may sit outside that workspace.
  const within = (cwd: string) => (folder ? cwd === folder || cwd.startsWith(folder + '/') : cwd === '');
  const owns = (t: Term) => within(t.cwd ?? '') || (t.workspace !== undefined && within(t.workspace));

  // Grouped by the directory each shell was spawned in. With several windows
  // open on different workspaces, a flat list is exactly how a command lands
  // in the wrong repo — so any group that is not this window's anchor starts
  // folded, and the anchored one starts open.
  const groups = $derived.by(() => {
    const by = new Map<string, Term[]>();
    for (const t of terms) {
      const k = t.cwd ?? '';
      const g = by.get(k);
      if (g) g.push(t);
      else by.set(k, [t]);
    }
    return [...by].map(([cwd, items]) => ({ cwd, items, mine: items.some(owns) }));
  });
  let folded = $state<Record<string, boolean>>({});
  const isFolded = (cwd: string, mine: boolean) => folded[cwd] ?? !mine;

  const RAIL_KEY = 'ghmd.termRail';
  const storedRail = typeof localStorage !== 'undefined' ? localStorage.getItem(RAIL_KEY) : null;
  let railW = $state(storedRail !== null && Number.isFinite(+storedRail) ? Math.min(420, Math.max(0, +storedRail)) : 168);
  let railPrev = 168;
  function persistRail() {
    try { localStorage.setItem(RAIL_KEY, String(railW)); } catch { /* private mode */ }
  }
  function toggleRail() {
    if (railW > 0) { railPrev = railW; railW = 0; } else railW = railPrev || 168;
    persistRail();
  }
  // Pointer capture rather than window listeners: the cursor leaves the 4px
  // handle on the very first move, and without capture the drag would end
  // there. Width is measured from the container's right edge so the handle
  // stays under the pointer regardless of where the panel sits.
  function startDrag(e: PointerEvent) {
    const bar = e.currentTarget as HTMLElement;
    bar.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const box = bar.parentElement?.getBoundingClientRect();
      if (!box) return;
      const raw = Math.min(420, Math.max(0, box.right - ev.clientX));
      // Magnets, because a free-running rail settles on widths nobody wants:
      // anything narrower than a readable name collapses, and the default
      // width re-attracts so a nudged rail can be restored by feel.
      railW = raw < 48 ? 0 : Math.abs(raw - 168) < 24 ? 168 : Math.round(raw);
    };
    // A cancelled pointer (touch scroll, OS gesture) ends the drag like a release.
    const up = (ev: PointerEvent) => {
      if (bar.hasPointerCapture(ev.pointerId)) bar.releasePointerCapture(ev.pointerId);
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      bar.removeEventListener('pointercancel', up);
      persistRail();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  }

  async function api(path: string, init?: RequestInit) {
    const res = await fetch(path, init);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
    return body;
  }

  // Adopt whatever the server already has (survives a browser reload), but
  // activate only a shell belonging to this workspace. A window with none of
  // its own opens one rather than borrowing a neighbour's — attaching to the
  // first session in registry order is how a command lands in another repo.
  const listUrl = $derived(`/api/terminals${ns ? `?ns=${encodeURIComponent(ns)}` : ''}`);
  // Chat only: `terms` holds the views opened in this window, not every chat on
  // the server. The one on screen comes back after a reload.
  const OPEN_KEY = 'ghmd.chat.open';
  function show(t: Term) {
    // One tmux view at a time: a second attached one would keep resizing the
    // session for whoever else is looking at it.
    terms = [...terms.filter((x) => x.id !== t.id && x.mode !== 'tmux'), t];
    activeId = t.id;
  }
  $effect(() => {
    if (ns !== 'chat' || !booted) return;
    try {
      if (activeId) sessionStorage.setItem(OPEN_KEY, activeId);
      else sessionStorage.removeItem(OPEN_KEY);
    } catch { /* private mode */ }
  });
  // Leaves the screen only. Nothing is ended: that is the Stop button's job.
  function closeView() {
    terms = terms.filter((t) => t.id !== activeId || t.mode !== 'tmux');
    activeId = null;
  }

  async function boot(autoSpawn = true) {
    try {
      const { terminals } = await api(listUrl);
      if (ns === 'chat') {
        const last = sessionStorage.getItem(OPEN_KEY);
        const found = ((terminals ?? []) as Term[]).find((t) => t.id === last && t.state !== 'ended');
        if (found) show(found);
        return;
      }
      terms = terminals ?? [];
      const mine = terms.filter(owns);
      if (mine.length > 0) activeId = mine[0].id;
      else if (autoSpawn) {
        await exerciseKnown;
        await spawn();
      }
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    } finally {
      booted = true;
    }
  }

  // One boot per panel, whichever path reaches it first. "Open new terminal
  // here" adopts without auto-spawning, because it is about to spawn its own.
  let bootOnce: Promise<void> | null = null;
  const ensureBooted = (autoSpawn = true) => (bootOnce ??= boot(autoSpawn));

  async function spawn(cwd?: string, extra: { resume?: string; label?: string; origin?: string; name?: string } = {}) {
    try {
      error = null;
      const target = cwd ?? folder;
      const q = new URLSearchParams();
      if (target) q.set('cwd', target);
      if (cwd === undefined && exerciseDir) q.set('exercise', exerciseDir);
      if (ns) q.set('ns', ns);
      if (extra.resume) q.set('resume', extra.resume);
      if (extra.label) q.set('label', extra.label);
      if (extra.origin) q.set('origin', extra.origin);
      if (extra.name) q.set('name', extra.name);
      const qs = q.toString();
      const t = await api(`/api/terminals${qs ? `?${qs}` : ''}`, { method: 'POST' });
      if (ns === 'chat') return show(t);
      // Never two entries with one id: the list is keyed by id, and a duplicate
      // (an older server reusing ids) breaks the whole panel.
      terms = [...terms.filter((x) => x.id !== t.id), t];
      activeId = t.id;
    } catch (e) {
      error = String((e as Error)?.message ?? e);
      // With a chat on screen the empty state, where `error` shows, is not there.
      if (ns === 'chat' && activeId) note(`Chat not started: ${error}`);
    }
  }

  const spawnNew = () => (onnew ? onnew() : void spawn());

  async function kill(id: string) {
    try {
      await api(`/api/terminals?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch {
      // Already gone server-side — drop it locally either way.
    }
    drop(id);
  }

  // The chat toolbar acts on the view that is on screen.
  let views = $state<Record<string, ReturnType<typeof TerminalView> | undefined>>({});
  const view = $derived(activeId ? views[activeId] : undefined);
  const current = $derived(terms.find((t) => t.id === activeId));
  // A tmux view exists only while it is on screen; unmounting closes its socket.
  const mounted = $derived(terms.filter((t) => t.mode !== 'tmux' || (visible && t.id === activeId)));
  async function copyName() {
    const name = current?.name ?? current?.title;
    if (name) await offerCopy(name, '');
  }
  let reading = $state(false);
  let copyingPrompt = $state(false);
  const kind = $derived(ns === 'chat' ? 'chat' as const : 'terminal' as const);
  // A press on these must not take the keyboard from the prompt.
  const keepFocus = (e: MouseEvent) => e.preventDefault();

  // The chat's own font size, so wide output fits by zooming the chat out
  // instead of widening the panel. Unset follows the terminal font size; the
  // buttons write the key, so the size persists and a settings.json edit
  // applies the same way. Bounds match the schema row.
  const CHAT_FONT_KEY = 'gh-md-editor.chat.fontSize';
  const CHAT_FONT_MIN = 8;
  const CHAT_FONT_MAX = 24;
  // An unset key reads back as undefined; null keeps the checks below simple.
  const chatFont = $derived(ns === 'chat' ? (setting<number | null>(CHAT_FONT_KEY) ?? null) : null);
  const termFont = $derived(setting<number>('terminal.integrated.fontSize'));
  const chatSize = $derived(chatFont ?? termFont);
  const chatPct = $derived(Math.round((chatSize / termFont) * 100));

  function saveChatFont(value: number | null) {
    writeUserSetting(CHAT_FONT_KEY, value).catch((e) => note(`Chat zoom not saved: ${(e as Error)?.message ?? e}`));
  }

  function zoomChat(step: 1 | -1) {
    const next = Math.min(CHAT_FONT_MAX, Math.max(CHAT_FONT_MIN, Math.round(chatSize) + step));
    if (next !== chatSize) saveChatFont(next);
  }

  async function copyPrompt() {
    if (!activeId || copyingPrompt) return;
    copyingPrompt = true;
    try {
      const { text, closed } = await api(`/api/terminals/prompt?id=${encodeURIComponent(activeId)}`, { method: 'POST' });
      const warning = closed ? '' : 'Vim is still open in the chat.';
      if (text) await offerCopy(text, warning);
      else note(`The prompt is empty. ${warning}`.trim());
    } catch (e) {
      note(`Prompt not copied: ${(e as Error)?.message ?? e}`);
    } finally {
      copyingPrompt = false;
    }
  }

  // Shell exited on its own, or was killed: remove the tab and fall back to a
  // neighbour. Deliberately no auto-respawn — a shell that dies instantly
  // would otherwise spin forever.
  function drop(id: string) {
    const idx = terms.findIndex((t) => t.id === id);
    if (idx === -1) return;
    terms = terms.filter((t) => t.id !== id);
    if (activeId !== id) return;
    if (ns === 'chat') { activeId = null; return; }
    // Fall back inside this workspace before reaching into another one.
    const mine = terms.filter(owns);
    const pool = mine.length > 0 ? mine : terms;
    activeId = pool[Math.min(idx, pool.length - 1)]?.id ?? null;
  }

  // A stopped chat, by its session id.
  export function gone(id: string) { drop(id); }
  // A chat the form just started.
  export async function open(t: Term) { await ensureBooted(false); error = null; show(t); }

  // Deferred until the panel is actually shown. The component stays mounted
  // for the life of the page so sessions survive a toggle, which meant every
  // workspace tab used to open a shell at load whether or not anyone asked.
  $effect(() => {
    if (visible) ensureBooted(autoSpawn);
  });

  // The list was read once at boot, so a shell opened from another window on
  // the same server never showed up here. Coming back to the window (focus or
  // tab shown again) picks up new sessions; entries already here are kept, and
  // ones the server lost report that themselves through their own socket.
  let opening: Promise<void> = Promise.resolve();
  $effect(() => { void terms.length; if (ns === 'chat') void activeId; if (booted) untrack(() => onchange?.()); });
  // Returns what the server has running now.
  async function refreshList(): Promise<Term[]> {
    if (!booted) return [];
    try {
      const { terminals } = await api(listUrl);
      if (ns === 'chat') return terminals ?? [];
      const have = new Set(terms.map((t) => t.id));
      const added = ((terminals ?? []) as Term[]).filter((t) => !have.has(t.id));
      if (added.length) terms = [...terms, ...added];
      return terminals ?? [];
    } catch { return []; /* offline: try again next time */ }
  }
  $effect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') refreshList(); };
    window.addEventListener('focus', refreshList);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', refreshList);
      document.removeEventListener('visibilitychange', onVis);
    };
  });

  // Ctrl/Cmd+Shift+` — new terminal, VS Code's binding. Dispatched by the app
  // shell so it can reveal the panel first.
  $effect(() => {
    // "Open new terminal here" rides the same event with a cwd detail.
    const onNew = async (e: Event) => {
      const d = (e as CustomEvent).detail ?? {};
      await ensureBooted(false);
      const extra = { resume: d.resume, label: d.label, origin: d.origin };
      if (ns !== 'chat' || !(d.resume || d.terminalId)) return void spawn(d.cwd, extra);
      // One at a time, so a double click cannot resume a conversation twice.
      opening = opening.then(async () => {
        const live = (await refreshList()).find((t) => t.state !== 'ended' && (t.id === d.terminalId || (d.resume && t.resume === d.resume)));
        if (live) show(live);
        else if (d.resume) await spawn(d.cwd, extra);
        else error = 'That chat is no longer running.';
      });
    };
    // A chat panel answers "start a chat" instead of "new terminal".
    const evName = ns === 'chat' ? 'gmd:new-chat' : 'gmd:new-terminal';
    window.addEventListener(evName, onNew);
    return () => window.removeEventListener(evName, onNew);
  });
</script>

<div class="tpanel">
  <div class="tbar">
    <span class="tbar-label">{label}</span>
    {#if terms.length > 0 && ns !== 'chat'}
      <span class="tbar-sub">{terms.length} session{terms.length === 1 ? '' : 's'}</span>
    {/if}
    {#if ns === 'chat' && current}
      <button type="button" class="tbar-name" title="Copy the session name, to find it in cc-web or tmux" onmousedown={keepFocus} onclick={copyName}>{current.name ?? current.title}</button>
    {/if}
    <span class="tbar-gap"></span>
    {#if activeId}
      <button type="button" class="tbar-btn" class:on={termWraps(kind)} title={`Word wrap: ${termWraps(kind) ? 'on' : 'off, long lines scroll sideways'}${labelSuffix('editor.action.toggleWordWrap')}`} aria-label="Word wrap" aria-pressed={termWraps(kind)} onmousedown={keepFocus} onclick={() => toggleTermWrap(kind)}><i class="codicon codicon-word-wrap" aria-hidden="true"></i></button>
    {/if}
    {#if ns === 'chat' && activeId}
      <button type="button" class="tbar-btn" title="Show screen text, to select and copy" aria-label="Show screen text" onclick={() => (reading = true)}><i class="codicon codicon-output" aria-hidden="true"></i></button>
      <button type="button" class="tbar-btn" title="Copy my prompt (opens it in vim and comes back)" aria-label="Copy my prompt" disabled={copyingPrompt} onmousedown={keepFocus} onclick={copyPrompt}><i class="codicon codicon-copy" aria-hidden="true"></i></button>
      <span class="tbar-sep"></span>
    {/if}
    <button type="button" class="tbar-btn" title={ns === 'chat' ? 'New chat' : `New terminal${labelSuffix('workbench.action.terminal.new')}`} onclick={spawnNew}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.25 2.75h1.5v4.5h4.5v1.5h-4.5v4.5h-1.5v-4.5h-4.5v-1.5h4.5z" /></svg>
    </button>
    {#if ns === 'chat'}
      {#if activeId}<button type="button" class="tbar-btn" title="Close this view. The chat keeps running." aria-label="Close this view" onclick={closeView}><i class="codicon codicon-close" aria-hidden="true"></i></button>{/if}
    {:else}
    <button
      type="button"
      class="tbar-btn"
      title="Kill active terminal"
      disabled={!activeId}
      onclick={() => activeId && kill(activeId)}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 1.5h3l.5 1h3v1.5H3V2.5h3zM4 5h8l-.6 9.5H4.6zm2.2 1.5.3 6.5h1l-.3-6.5zm3.6 0-.3 6.5h1l.3-6.5z" /></svg>
    </button>
    {/if}
  </div>

  <div class="tbody">
    {#if ns === 'chat' && activeId}
      <!-- Beside the prompt, where the pointer already is. A column, not an
           overlay, so it never covers the conversation. -->
      <div class="crail" role="group" aria-label="Zoom and scroll the chat">
        <button type="button" class="tbar-btn crail-btn" title="Zoom in the chat" aria-label="Zoom in the chat" disabled={chatSize >= CHAT_FONT_MAX} onmousedown={keepFocus} onclick={() => zoomChat(1)}><i class="codicon codicon-zoom-in" aria-hidden="true"></i></button>
        <button type="button" class="tbar-btn crail-btn crail-pct" title={chatFont === null ? `Chat font ${chatSize}px, same as the terminal` : `Chat font ${chatSize}px. Click to reset to the terminal size`} aria-label="Reset chat zoom" disabled={chatFont === null} onmousedown={keepFocus} onclick={() => saveChatFont(null)}>{chatPct}%</button>
        <button type="button" class="tbar-btn crail-btn" title="Zoom out the chat (more columns)" aria-label="Zoom out the chat" disabled={chatSize <= CHAT_FONT_MIN} onmousedown={keepFocus} onclick={() => zoomChat(-1)}><i class="codicon codicon-zoom-out" aria-hidden="true"></i></button>
        <span class="crail-gap"></span>
        <button type="button" class="tbar-btn crail-btn" title="Scroll up (PageUp)" aria-label="Scroll up" onmousedown={keepFocus} onclick={() => view?.scrollChat('up')}><i class="codicon codicon-fold-up" aria-hidden="true"></i></button>
        <button type="button" class="tbar-btn crail-btn" title="Scroll down (PageDown)" aria-label="Scroll down" onmousedown={keepFocus} onclick={() => view?.scrollChat('down')}><i class="codicon codicon-fold-down" aria-hidden="true"></i></button>
        <button type="button" class="tbar-btn crail-btn" title="Jump to the newest message (Ctrl+End)" aria-label="Jump to the newest message" onmousedown={keepFocus} onclick={() => view?.scrollChat('end')}><i class="codicon codicon-arrow-down" aria-hidden="true"></i></button>
      </div>
    {/if}
    <div class="tviews">
      {#each mounted as t (t.id)}
        <!-- A clean exit closes the tab, the way a terminal emulator does, and so
             does an exit the user just asked for (`exit` or Ctrl+D), whose code
             is only the last command's status. Anything else (a nonzero status
             with no input before it, a signal, a dropped socket) keeps the tab,
             so the failure and the output around it stay readable. -->
        <TerminalView bind:this={views[t.id]} id={t.id} fontSize={chatFont} takesFocus={ns !== 'chat'} copies={ns === 'chat'} chat={ns === 'chat'} visible={visible && t.id === activeId} onexit={(code, signal, byUser) => { if (code !== null && !signal && (code === 0 || byUser)) drop(t.id); }} />
      {/each}
      {#if booted && (terms.length === 0 || (ns === 'chat' && !activeId))}
        <div class="tempty">
          <span>{error ?? (ns === 'chat' ? 'No chat is open here.' : 'no terminal sessions')}</span>
          <button type="button" onclick={spawnNew}>{ns === 'chat' ? 'New chat' : 'New Terminal'}</button>
        </div>
      {/if}
    </div>

    {#if terms.length > 1 && ns !== 'chat'}
      <div
        class="trail-grip"
        role="separator"
        aria-label="Resize terminal list — double-click to collapse"
        aria-orientation="vertical"
        tabindex="-1"
        onpointerdown={startDrag}
        ondblclick={toggleRail}
      ></div>
      <ul class="tlist" class:collapsed={railW === 0} style="width: {railW}px">
        {#each groups as g (g.cwd)}
          <li class="tgroup">
            <button
              type="button"
              class="tgroup-head"
              title={g.cwd || 'server root'}
              onclick={() => (folded[g.cwd] = !isFolded(g.cwd, g.mine))}
            >
              <span class="tgroup-chev" class:open={!isFolded(g.cwd, g.mine)}>▸</span>
              <span class="tgroup-name">{leafOf(g.cwd) || 'root'}</span>
              <span class="tgroup-count">{g.items.length}</span>
            </button>
            {#if !isFolded(g.cwd, g.mine)}
              <ul class="tgroup-body">
                {#each g.items as t (t.id)}
                  <li>
                    <button
                      type="button"
                      class="tlist-row"
                      class:active={t.id === activeId}
                      onclick={() => { activeId = t.id; }}
                    >
                      <svg class="tlist-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2.5h12v11H2zm2.2 2.6 2.2 2.4-2.2 2.4.9.8 3-3.2-3-3.2zM8.4 10.2h4v1.2h-4z" /></svg>
                      <span class="tlist-name">{terms.indexOf(t) + 1}: {t.title}</span>
                      <span
                        class="tlist-kill"
                        title="Kill terminal"
                        role="button"
                        tabindex="-1"
                        onclick={(e) => { e.stopPropagation(); kill(t.id); }}
                        onkeydown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); kill(t.id); } }}
                      ><i class="codicon codicon-close" aria-hidden="true"></i></span>
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>

{#if reading}<ScreenTextDialog read={() => view?.screenText() ?? ''} onclose={() => (reading = false)} />{/if}

<style>
  .tpanel {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .tbar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 6px;
    padding: 3px 6px 2px 12px;
  }
  .tbar-label {
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #949494;
  }
  .tbar-sub {
    font-size: 11px;
    color: #8a8a8a;
  }
  .tbar-name { min-width: 0; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 6px; background: transparent; color: #c5c8c6; border: none; border-radius: 4px; font-size: 11px; cursor: pointer; }
  .tbar-name:hover { background: #333; }
  .tbar-gap {
    flex: 1 1 auto;
  }
  .tbar-sep { flex: 0 0 auto; width: 1px; height: 14px; background: #404040; }
  .tbar-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: #949494;
    cursor: pointer;
  }
  .tbar-btn:hover:not(:disabled) {
    background: #353535;
    color: #c5c8c6;
  }
  .tbar-btn.on {
    background: #353535;
    color: #e58520;
  }
  .tbar-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }
  .tbar-btn svg {
    width: 14px;
    height: 14px;
    fill: currentColor;
  }
  .tbody {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
  }
  .crail {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 8px;
    padding: 0 0 8px 6px;
    /* In a very short panel the buttons shrink, then clip; spilling upward
       would cover the header and take its clicks. */
    min-height: 0;
    overflow: hidden;
  }
  .crail-btn {
    flex: 0 1 28px;
    min-height: 16px;
    width: 28px;
    height: 28px;
    border: 1px solid #6e6e6e;
    background: #272727;
  }
  .crail-pct {
    font-size: 9px;
    font-variant-numeric: tabular-nums;
    padding: 0;
  }
  .crail-gap {
    flex: 0 0 4px;
  }
  .crail-btn:focus-visible {
    outline: 2px solid #c5c8c6;
    outline-offset: -2px;
  }
  .tviews {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    /* xterm rounds rows up, so the canvas can overhang the panel by a few
       pixels — clip it instead of letting it paint past the bottom edge. */
    overflow: hidden;
  }
  .tempty {
    position: absolute;
    inset: 0;
    display: flex;
    gap: 10px;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    color: #949494;
  }
  .tempty button {
    background: #353535;
    color: #c5c8c6;
    border: 1px solid #404040;
    border-radius: 6px;
    padding: 3px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .tempty button:hover {
    border-color: #e58520;
  }
  /* 4px of grab area with no visual weight until hovered. touch-action has to
     be none or a touch drag scrolls the panel instead of resizing it. */
  .trail-grip {
    flex: 0 0 auto;
    width: 4px;
    background: transparent;
    cursor: col-resize;
    touch-action: none;
  }
  .trail-grip:hover { background: #e58520; }
  .tgroup { list-style: none; }
  .tgroup-head {
    display: flex;
    align-items: center;
    gap: 4px;
    width: 100%;
    padding: 2px 6px;
    border: none;
    background: transparent;
    color: #8a8a8a;
    font-size: 11px;
    text-align: left;
    cursor: pointer;
  }
  .tgroup-head:hover { background: #272727; }
  .tgroup-chev {
    flex: 0 0 auto;
    width: 10px;
    display: inline-block;
    transition: transform 0.1s linear;
  }
  .tgroup-chev.open { transform: rotate(90deg); }
  .tgroup-name {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tgroup-count {
    flex: 0 0 auto;
    padding: 0 5px;
    border-radius: 8px;
    background: #353535;
    color: #949494;
    font-size: 10px;
    line-height: 14px;
  }
  .tgroup-body {
    margin: 0;
    padding: 0 0 2px;
    list-style: none;
  }
  .tlist.collapsed { border-left: none; }
  .tlist {
    flex: 0 0 auto;
    width: 168px;
    margin: 0;
    padding: 2px 0;
    list-style: none;
    overflow-y: auto;
    border-left: 1px solid #404040;
  }
  .tlist-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 3px 6px 3px 10px;
    border: none;
    border-left: 2px solid transparent;
    background: transparent;
    color: #949494;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .tlist-row:hover {
    background: #272727;
  }
  .tlist-row.active {
    background: #232323;
    border-left-color: #e58520;
    color: #c5c8c6;
  }
  .tlist-icon {
    flex: 0 0 auto;
    width: 13px;
    height: 13px;
    fill: currentColor;
    opacity: 0.8;
  }
  .tlist-name {
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tlist-kill {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    line-height: 15px;
    text-align: center;
    border-radius: 4px;
    opacity: 0;
    font-size: 14px;
  }
  .tlist-row:hover .tlist-kill,
  .tlist-row.active .tlist-kill {
    opacity: 0.7;
  }
  .tlist-kill:hover {
    background: #404040;
    opacity: 1;
  }
</style>
