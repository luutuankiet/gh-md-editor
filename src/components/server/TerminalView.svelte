<script lang="ts">
  import { Terminal, type ILink } from '@xterm/xterm';
  import { FitAddon } from '@xterm/addon-fit';
  import { Unicode11Addon } from '@xterm/addon-unicode11';
  import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
  import { untrack } from 'svelte';
  import '@xterm/xterm/css/xterm.css';
  import { setting } from '../../lib/settings-schema.svelte';
  import { findPaths } from '../../lib/term-links';
  import { findUrls, logicalLine, type Cell, type Logical, type UrlHit } from '../../lib/term-rows';
  import { offerCopy } from '../../lib/clip-card';
  import { toClipboard } from '../../lib/clipboard';
  import { openExternal } from '../../lib/open-external';
  import { NO_WRAP_COLS, termWraps, toggleTermWrap } from '../../lib/term-wrap.svelte';
  import { matches as matchesKey } from '../../lib/keybindings.svelte';
  import { IS_MAC, MOD_NAME, fileFromWorkspace, ideFileUrl, isMenuPress, linkGesture, offerLinkMenu } from '../../lib/link-gestures';

  const TERM_FONT = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace';

  // The app zoom (gh-md-editor.window.zoom). Inside a CSS-zoomed page xterm
  // maps the mouse to the wrong cell (it divides window coordinates by its
  // unzoomed cell size), so the terminal undoes the zoom on its own element
  // and takes it as a bigger font instead.
  const appZoom = $derived(setting<number>('gh-md-editor.window.zoom') / 100);

  // The terminal.integrated.* settings an open terminal can take on the fly.
  function termLook() {
    return {
      fontFamily: setting<string>('terminal.integrated.fontFamily') || TERM_FONT,
      fontSize: Math.round((fontSize ?? setting<number>('terminal.integrated.fontSize')) * appZoom * 10) / 10,
      lineHeight: setting<number>('terminal.integrated.lineHeight'),
      cursorBlink: setting<boolean>('terminal.integrated.cursorBlinking'),
      cursorStyle: setting<'block' | 'line' | 'underline'>('terminal.integrated.cursorStyle') === 'line' ? 'bar' as const : setting<'block' | 'underline'>('terminal.integrated.cursorStyle'),
    };
  }

  // One xterm bound to one server-side pty session. The component stays
  // mounted while hidden so the viewport, scrollback and selection survive a
  // tab switch; only an explicit kill tears it down.
  let {
    id,
    visible = true,
    takesFocus = true,
    copies = false,
    fontSize = null,
    chat = false,
    onexit,
  }: {
    id: string;
    visible?: boolean;
    // Font size in px for this terminal alone (the chat's zoom); null follows
    // terminal.integrated.fontSize.
    fontSize?: number | null;
    // Answers "Focus Terminal"; off for chat, which can be on screen beside it.
    takesFocus?: boolean;
    // A chat scrolls on the server, which knows whether tmux or the program
    // inside holds the history.
    chat?: boolean;
    // Whether the program inside may put text on the clipboard; on for chat.
    copies?: boolean;
    // `byUser` is true when the user sent input just before the exit (typing
    // `exit`, Ctrl+D), so the panel can tell a deliberate exit from a crash.
    onexit?: (code: number | null, signal: number, byUser: boolean) => void;
  } = $props();

  let root = $state<HTMLDivElement | null>(null);
  // Scrolls sideways while word wrap is off and the terminal is wider than the panel.
  let scroller = $state<HTMLDivElement | null>(null);
  const kind = $derived(chat ? 'chat' as const : 'terminal' as const);
  const wrap = $derived(termWraps(kind));
  // The live socket's send, set by the effect that owns the socket.
  let sendMsg: ((msg: object) => void) | null = null;
  // Raised to attach again after tmux detached this view.
  let attempt = $state(0);
  let status = $state<'connecting' | 'live' | 'reconnecting' | 'gone'>('connecting');
  // Why the session ended. Kept on screen rather than letting the tab vanish:
  // a shell that died on an error printed the reason a line or two above, and
  // a panel that goes black without saying anything reads as a crash.
  // `lost` is a dropped socket (retrying); `orphan` is a reconnect that found
  // the server no longer knows this shell, usually because it was restarted.
  let exit = $state<{ code: number | null; signal: number; lost: boolean; orphan?: boolean; detached?: boolean } | null>(null);
  const exitNote = $derived(
    !exit
      ? ''
      : exit.orphan
        ? 'This shell no longer exists on the server (it was probably restarted). Its output is kept; close the tab to discard it.'
      : exit.lost
        ? 'Connection to this shell was lost. Reconnecting... its output is kept.'
        : exit.signal
          ? `Shell killed by signal ${exit.signal}.`
          : exit.code === null
            ? 'Process exited.'
            : `Process exited with code ${exit.code}.`,
  );

  let term: Terminal | null = null;
  let fit: FitAddon | null = null;
  let search: SearchAddon | null = null;

  // Find in the terminal, as in VS Code: Cmd/Ctrl+F opens it, every match is
  // highlighted and ticked on the overview ruler beside the scrollbar.
  let findOpen = $state(false);
  let findQuery = $state('');
  let findCase = $state(false);
  let findWord = $state(false);
  let findRegex = $state(false);
  let findResult = $state<{ index: number; count: number }>({ index: -1, count: 0 });
  let findInput = $state<HTMLInputElement | null>(null);

  function findOpts(incremental = false): ISearchOptions {
    return {
      caseSensitive: findCase,
      wholeWord: findWord,
      regex: findRegex,
      incremental,
      decorations: {
        matchBackground: 'rgba(234, 92, 0, 0.33)',
        matchBorder: 'transparent',
        matchOverviewRuler: '#d18616',
        activeMatchBackground: '#e58520',
        activeMatchBorder: '#ffffff',
        activeMatchColorOverviewRuler: '#ffffff',
      },
    };
  }

  function runFind(dir: 'next' | 'prev' | 'live') {
    if (!search) return;
    if (!findQuery) { search.clearDecorations(); findResult = { index: -1, count: 0 }; return; }
    // A half-typed regex like `(` is not an error worth throwing over.
    try {
      if (dir === 'prev') search.findPrevious(findQuery, findOpts());
      else search.findNext(findQuery, findOpts(dir === 'live'));
    } catch { findResult = { index: -1, count: 0 }; }
  }

  function openFind() {
    // A selection on one line seeds the query, as in VS Code.
    const sel = term?.getSelection() ?? '';
    if (sel && !sel.includes('\n')) findQuery = sel;
    findOpen = true;
    requestAnimationFrame(() => { findInput?.focus(); findInput?.select(); if (findQuery) runFind('live'); });
  }

  function closeFind() {
    findOpen = false;
    search?.clearDecorations();
    findResult = { index: -1, count: 0 };
    term?.focus();
  }

  function onFindKey(e: KeyboardEvent) {
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
    else if (e.key === 'Enter') { e.preventDefault(); runFind(e.shiftKey ? 'prev' : 'next'); }
    else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === 'KeyF') { e.preventDefault(); findInput?.select(); }
  }

  const findLabel = $derived(
    !findQuery ? 'No results' : findResult.count === 0 ? 'No results' : findResult.index < 0 ? `? of ${findResult.count}` : `${findResult.index + 1} of ${findResult.count}`,
  );

  const cellWidth = (t: Terminal): number => (t as any)._core._renderService.dimensions.css.cell.width;

  // Size the grid: to the panel, or to NO_WRAP_COLS when word wrap is off and
  // the panel holds fewer.
  function refit() {
    if (!term || !fit || !root || !scroller) return;
    const left = scroller.scrollLeft;
    root.style.width = '';
    const own = fit.proposeDimensions();
    if (termWraps(kind) || !own || own.cols >= NO_WRAP_COLS) fit.fit();
    else {
      const strip = term.options.overviewRuler?.width ?? 0;
      root.style.width = `${Math.ceil(NO_WRAP_COLS * cellWidth(term)) + strip}px`;
      // Asked again: the sideways scrollbar is there now and takes some height.
      const rows = fit.proposeDimensions()?.rows ?? own.rows;
      if (term.cols !== NO_WRAP_COLS || term.rows !== rows) term.resize(NO_WRAP_COLS, rows);
      scroller.scrollLeft = left;
    }
    pinScrollbar();
  }

  // The vertical scrollbar sits at the far right of the wide terminal; keep it
  // at the right edge of what is on screen.
  function pinScrollbar() {
    if (!scroller || !root) return;
    root.style.setProperty('--bar-shift', `${Math.min(0, scroller.scrollLeft + scroller.clientWidth - root.offsetWidth)}px`);
  }

  // Typing past the edge brings the cursor back into view, as an editor does.
  function revealCursor() {
    if (!term || !scroller || !root || root.offsetWidth <= scroller.clientWidth) return;
    const cell = cellWidth(term);
    const x = term.buffer.active.cursorX * cell;
    const margin = Math.min(cell * 5, scroller.clientWidth / 4);
    if (x < scroller.scrollLeft + margin) scroller.scrollLeft = x - margin;
    else if (x + cell + margin > scroller.scrollLeft + scroller.clientWidth) scroller.scrollLeft = x + cell + margin - scroller.clientWidth;
  }

  // Sideways wheel moves the view. Taken before xterm, which hands every wheel
  // event to a program that uses the mouse.
  function onWheel(e: WheelEvent) {
    if (!scroller || !root || root.offsetWidth <= scroller.clientWidth || e.ctrlKey) return;
    const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
    if (!dx || (!e.shiftKey && Math.abs(e.deltaY) >= Math.abs(dx))) return;
    e.preventDefault();
    e.stopPropagation();
    scroller.scrollLeft += e.deltaMode === 1 ? dx * 16 : dx;
  }
  $effect(() => {
    const el = scroller;
    el?.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => el?.removeEventListener('wheel', onWheel, true);
  });

  $effect(() => { void wrap; untrack(() => { if (visible) refit(); }); });

  // A settings change restyles open terminals and refits them to the new cell size.
  $effect(() => {
    const look = termLook();
    const t = untrack(() => term);
    if (!t) return;
    let changed = false;
    for (const [k, v] of Object.entries(look)) {
      if ((t.options as Record<string, unknown>)[k] !== v) { (t.options as Record<string, unknown>)[k] = v; changed = true; }
    }
    if (changed) untrack(refit);
  });

  export function focus() {
    term?.focus();
  }

  // What is in the buffer as plain text, wrapped lines joined. A full-screen
  // program keeps no scrollback, so for one this is the visible screen.
  export function screenText(): string {
    const b = term?.buffer.active;
    if (!b) return '';
    let out = '';
    for (let y = Math.max(0, b.length - 5000); y < b.length; y++) {
      const wraps = b.getLine(y + 1)?.isWrapped ?? false;
      out += (b.getLine(y)?.translateToString(!wraps) ?? '') + (wraps ? '' : '\n');
    }
    return out.trimEnd();
  }

  // Scroll the conversation. A full-screen program scrolls itself, so it gets
  // the key; otherwise the conversation is this terminal's own scrollback.
  export function scrollChat(to: 'up' | 'down' | 'end') {
    if (chat) return sendMsg?.({ t: 'scroll', to });
    if (!term) return;
    if (term.buffer.active.type === 'alternate') term.input({ up: '\x1b[5~', down: '\x1b[6~', end: '\x1b[1;5F' }[to], false);
    else if (to === 'end') term.scrollToBottom();
    else term.scrollPages(to === 'up' ? -1 : 1);
  }

  $effect(() => {
    if (!root) return;
    void attempt;
    const sessionId = id;

    const t = new Terminal({
      ...untrack(termLook),
      // Required before the unicode version can be switched below: xterm gates
      // that behind proposed-API consent and throws without it.
      allowProposedApi: true,
      // The strip to the right of the scrollbar where find ticks its matches.
      overviewRuler: { width: 10 },
      // The server's 200k-char replay buffer only refills a reattaching tab.
      // What the scrollbar actually walks is this, and xterm's default of
      // 1000 lines is why a `git push` scrolled back barely two screens.
      scrollback: untrack(() => setting<number>('terminal.integrated.scrollback')),
      theme: {
        background: '#1e1e1e',
        foreground: '#c5c8c6',
        cursor: '#e58520',
        selectionBackground: 'rgba(229, 133, 32, 0.45)',
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    const sa = new SearchAddon();
    t.loadAddon(sa);
    sa.onDidChangeResults((r) => { findResult = { index: r.resultIndex, count: r.resultCount }; });
    search = sa;
    // Links follow the browser's gestures: Cmd-click (Ctrl-click off the Mac)
    // opens a tab, Shift-click a window, a right click the browser's own link
    // menu. A plain click has to stay free for selecting text and focusing the
    // shell. The title on the host is the hint while hovering.
    // Unicode 11 has to be activated after loading: the addon only registers
    // the tables, and leaving v6 active is what makes emoji and CJK drift a
    // column inside TUIs.
    const mac = IS_MAC;
    const linkHint = `${MOD_NAME}+click to open, Shift+click for a new window`;
    const workspace = () => new URLSearchParams(location.search).get('folder') ?? '';
    // The address of the link under the pointer, for the right-click menu.
    let hovered: string | null = null;
    const hover = (url: string, hint: string) => { hovered = url; root?.setAttribute('title', hint); };
    const leave = () => { hovered = null; root?.removeAttribute('title'); };
    // Shift is also how a selection is extended, or started inside a program
    // that has taken the mouse. Shift-click follows a link only when nothing
    // was selected and the pointer did not drag.
    let press = { x: 0, y: 0, selected: false };
    const gesture = (ev: MouseEvent) => {
      const how = linkGesture(ev);
      if (how !== 'window') return how;
      if (press.selected || Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 4) return null;
      t.clearSelection();
      return how;
    };
    const onPress = (ev: MouseEvent) => {
      press = { x: ev.clientX, y: ev.clientY, selected: t.hasSelection() };
      if (!hovered || !isMenuPress(ev)) return;
      // Kept from xterm, which would pass the press to a program using the mouse.
      ev.stopPropagation();
      offerLinkMenu(hovered);
    };
    root.addEventListener('mousedown', onPress, true);
    // A link into this IDE, kept from handing itself back to this same tab.
    const pageUrl = (uri: string) => {
      try {
        const u = new URL(uri, location.href);
        if (u.origin !== location.origin || !(u.searchParams.has('file') || u.searchParams.has('dir'))) return uri;
        u.searchParams.set('newtab', '1');
        return u.href;
      } catch { return uri; }
    };
    // Cmd-click on a file opens an editor tab here, whichever workspace of this
    // server the link names. A folder of another workspace, an exercise and any
    // other link get a new tab (which hands itself to a matching tab if one
    // exists, see src/lib/link-handoff.ts).
    const follow = (ev: MouseEvent, uri: string) => {
      const how = gesture(ev);
      if (!how) return;
      if (how === 'window') { openExternal(pageUrl(uri), how); return; }
      try {
        const u = new URL(uri, location.href);
        const here = workspace();
        const dir = !u.searchParams.has('file') && u.searchParams.get('dir') !== null;
        const file = u.searchParams.get('file') ?? u.searchParams.get('dir');
        const norm = (f: string) => f.replace(/\/+$/, '');
        const folder = u.searchParams.get('folder') ?? '';
        const local = !file || u.origin !== location.origin ? null
          : norm(folder) === norm(here) ? file
          : dir || u.searchParams.has('exercise') ? null
          : fileFromWorkspace(here, folder, file);
        if (local) {
          const hash = u.hash.replace(/^#/, '');
          const line = u.searchParams.get('line') ?? (/^L\d+(-L?\d+)?$/i.test(hash) ? hash : null);
          window.dispatchEvent(new CustomEvent('gmd:open-link', { detail: { file: local, line, dir } }));
          return;
        }
      } catch { /* not a URL: let the browser have it */ }
      openExternal(uri, how);
    };
    // OSC 8 hyperlinks (the ones a CLI prints with hidden targets) take the
    // same path rather than xterm's default confirm-and-open.
    t.options.linkHandler = {
      activate: (ev, text) => follow(ev, text),
      hover: (_ev, text) => hover(pageUrl(text), linkHint),
      leave,
    };
    // A link's cells, which may run over several rows.
    const rangeOf = (l: Logical, start: number, end: number) => ({ start: l.at[start], end: l.at[end - 1] });
    // A file on the row after a full-width address is that file, not the
    // address's tail, unless the address plainly goes on.
    const cutAtFile = async (line: Logical, u: UrlHit): Promise<UrlHit> => {
      for (const at of u.joins) {
        if (/[/=&?%#-]/.test(line.text[at - 1])) continue;
        const file = findPaths(line.text.slice(at))[0];
        if (file?.start !== 0 || !(await resolvePaths([file.path]))[0]) continue;
        return { ...u, end: at, url: line.text.slice(u.start, at) };
      }
      return u;
    };
    t.registerLinkProvider({
      async provideLinks(y, done) {
        const line = logicalLine(t, y);
        const urls = line ? await Promise.all(findUrls(line).map((u) => cutAtFile(line, u))) : [];
        const links = urls.map((u) => ({
          range: rangeOf(line!, u.start, u.end),
          text: u.url,
          decorations: { underline: true, pointerCursor: true },
          activate: (ev: MouseEvent) => follow(ev, u.url),
          hover: () => hover(pageUrl(u.url), linkHint),
          leave,
        })).filter((l) => l.range.start.y <= y && l.range.end.y >= y);
        done(links.length ? links : undefined);
      },
    });
    // File paths in the output (dbt's models/x.sql, tsc's src/a.ts(12,5),
    // /abs/path:3:7) open as editor tabs on Cmd/Ctrl-click, as in VS Code,
    // and in a new IDE window on Shift-click.
    // Only paths the server finds on disk get a link: it resolves relative ones
    // against the shell's current directory. Answers are cached briefly, since
    // a hover asks about every path on the line and the shell may cd away.
    const fileHint = `${MOD_NAME}+click to open in the editor, Shift+click for a new window`;
    const pathCache = new Map<string, { at: number; v: Promise<string | null> }>();
    const resolvePaths = (paths: string[]) => {
      const now = Date.now();
      const ask = [...new Set(paths)].filter((p) => !(now - (pathCache.get(p)?.at ?? 0) < 10_000));
      if (ask.length) {
        const qs = ask.map((p) => `&path=${encodeURIComponent(p)}`).join('');
        const all = fetch(`/api/term-paths?term=${encodeURIComponent(sessionId)}${qs}`)
          .then((r) => (r.ok ? r.json() : { found: {} }))
          .then((j: { found?: Record<string, string> }) => j.found ?? {}, () => ({} as Record<string, string>));
        for (const p of ask) pathCache.set(p, { at: now, v: all.then((f) => f[p] ?? null) });
      }
      return Promise.all(paths.map((p) => pathCache.get(p)!.v));
    };
    t.registerLinkProvider({
      provideLinks(y, done) {
        // The joined line first, then the row on its own: rows joined by
        // mistake glue two words together and hide a path that was whole.
        // Only files that exist become links, so a wrong join shows nothing.
        const joined = logicalLine(t, y);
        const alone = joined?.guesses.length ? logicalLine(t, y, true) : null;
        const hits = [joined, alone].flatMap((line) => (line ? findPaths(line.text).map((h) => ({ ...h, from: line })) : []))
          .filter((h) => h.from.at[h.start].y <= y && h.from.at[h.end - 1].y >= y);
        if (!hits.length) return done(undefined);
        void resolvePaths(hits.map((h) => h.path)).then((found) => {
          const links: ILink[] = [];
          const key = (c: Cell) => c.y * 10_000 + c.x;
          hits.forEach((h, i) => {
            const target = found[i];
            if (!target) return;
            const range = rangeOf(h.from, h.start, h.end);
            if (links.some((l) => key(l.range.start) <= key(range.end) && key(l.range.end) >= key(range.start))) return;
            links.push({
              range,
              text: h.from.text.slice(h.start, h.end),
              decorations: { underline: true, pointerCursor: true },
              activate: (ev: MouseEvent) => {
                const how = gesture(ev);
                if (!how) return;
                if (how === 'window') { openExternal(ideFileUrl(workspace(), target, h), how); return; }
                const col: [number, number] | undefined = h.col ? [h.col - 1, h.col - 1] : undefined;
                window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: { kind: 'file', path: target, line: h.line, col } }));
              },
              hover: () => hover(ideFileUrl(workspace(), target, h), fileHint),
              leave,
            });
          });
          done(links.length ? links : undefined);
        });
      },
    });
    // A program that has taken the mouse (Claude Code) does its own selecting
    // and hands the text over with OSC 52, which xterm ignores by default. Only
    // the chat on screen may use the clipboard, and never from replayed output.
    let replaying = false;
    let lastCopy = { text: '', at: 0 };
    if (untrack(() => copies)) {
      t.parser.registerOscHandler(52, (data) => {
        const b64 = data.slice(data.indexOf(';') + 1);
        if (replaying || !b64 || b64 === '?' || !untrack(() => visible)) return true;
        let text = '';
        try { text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))); } catch { return true; }
        const now = Date.now();
        const again = text === lastCopy.text && now - lastCopy.at < 1000;
        lastCopy = { text, at: now };
        if (!again) void offerCopy(text);
        return true;
      });
    }
    // Width tables are a nicety; the shell behind them is not. A throw here
    // used to happen before the socket below was even created, which left the
    // panel saying "connecting…" forever with no way back.
    try {
      t.loadAddon(new Unicode11Addon());
      t.unicode.activeVersion = '11';
    } catch (e) {
      console.warn('unicode11 unavailable', e);
    }
    t.open(root);
    // xterm's own link handling sits on this element and reporting the mouse
    // to the program on its parent. Stopping between the two keeps a click
    // that follows a link from also reaching a program that opens links itself.
    t.element?.querySelector('.xterm-screen')?.addEventListener('mousedown', (e) => {
      const ev = e as MouseEvent;
      if (!hovered || t.modes.mouseTrackingMode === 'none' || linkGesture(ev) !== 'tab') return;
      ev.preventDefault();
      ev.stopPropagation();
    });
    term = t;
    fit = f;
    untrack(refit);

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${location.host}/api/pty?id=${encodeURIComponent(sessionId)}`;
    // The socket is only a view onto the pty: a drop (sleep, Wi-Fi change,
    // server hiccup) leaves the shell running, so the tab reattaches on its own
    // with backoff instead of sitting on a dead socket until it is closed.
    let ws: WebSocket | null = null;
    let disposed = false;
    let everOpened = false;
    let retryDelay = 500;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let lastInputAt = 0;
    const send = (msg: object) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    sendMsg = send;
    // Every refit that changes the grid tells the pty, whatever caused it: a
    // panel drag, or a font change (settings, the chat zoom) that keeps the
    // panel size but changes how many cells fit in it.
    t.onResize(({ cols, rows }) => send({ t: 'r', cols, rows }));
    const connect = () => {
      const sock = new WebSocket(url);
      ws = sock;
      const reattach = everOpened;
      // On a reattach the server replays its whole output buffer as the first
      // data frame. Clearing the screen right before it lands keeps the output
      // from showing twice; waiting for that frame (rather than clearing on
      // open) keeps the old output if the server answers "no such shell".
      let pendingReset = reattach;
      sock.onopen = () => {
        if (ws !== sock) return;
        everOpened = true;
        retryDelay = 500;
        status = 'live';
        if (exit?.lost) exit = null;
        send({ t: 'r', cols: t.cols, rows: t.rows });
        // Untracked deliberately: reading `visible` bare made this creation
        // effect depend on it, so every terminal tab switch tore down the xterm
        // and its socket and rebuilt them, the "connecting…" hang that also lost
        // the scrollback.
        if (untrack(() => visible)) t.focus();
      };
      sock.onmessage = (ev) => {
        if (ws !== sock) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.t === 'd') {
          if (pendingReset) { pendingReset = false; t.reset(); }
          if (msg.replay) { replaying = true; t.write(msg.d, () => { replaying = false; }); }
          else t.write(msg.d);
        }
        else if (msg.t === 'open') {
          // `code-gh` ran in this shell and the server pushed the request back
          // down this socket. The editor shell owns tabs and workspaces, so hand
          // it over as an event rather than reaching across from here.
          window.dispatchEvent(new CustomEvent('gmd:open-request', { detail: msg }));
        }
        else if (msg.t === 'x') {
          status = 'gone';
          // A real exit always carries `signal`; the server's "unknown session"
          // reply does not. On a reattach that means the shell is gone (server
          // restart), not that it exited cleanly, so the tab stays with its
          // output instead of being closed as a code-0 exit.
          if (reattach && msg.signal === undefined) {
            exit = { code: null, signal: 0, lost: true, orphan: true };
            return;
          }
          // Only this view was detached; the session behind it still runs.
          if (msg.detached) {
            exit = { code: null, signal: 0, lost: false, detached: true };
            return;
          }
          exit = { code: msg.code ?? null, signal: msg.signal ?? 0, lost: false };
          onexit?.(msg.code ?? null, msg.signal ?? 0, Date.now() - lastInputAt < 2000);
        }
      };
      sock.onclose = () => {
        if (ws !== sock || disposed || status === 'gone') return;
        // The socket died, which says nothing about the pty behind it: the
        // server may still be holding a live session. Reported as a lost
        // connection, not an exit, while the retry runs.
        status = 'reconnecting';
        exit = { code: null, signal: 0, lost: true };
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => { if (!disposed) connect(); }, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10_000);
      };
    };
    connect();
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    // Later, not now: the cursor moves when the program answers the key.
    t.onKey(() => { clearTimeout(revealTimer); revealTimer = setTimeout(revealCursor, 80); });
    t.onData((d) => {
      lastInputAt = Date.now();
      send({ t: 'd', d });
    });

    // xterm carried a translation from 2016 that turned Alt+Arrow into word
    // motion; version 6 removed it deliberately and told embedders to supply
    // the binding themselves. What reaches the shell now is the raw
    // modified-arrow sequence \e[1;3D, which zsh's emacs keymap never binds —
    // so the line editor beeps and the trailing "D" self-inserts, and
    // Option+Left types a letter instead of moving a word. Ctrl+U is the same
    // mismatch from the other side: readline discards to the start of the
    // line, but zsh's ^U is kill-whole-line and takes the text ahead of the
    // cursor with it. Both are answered by sending what every line editor
    // already understands, rather than asking each user to edit a shell rc
    // file that would not travel with this package. \e- is a negative
    // argument and kill-line under one kills backwards, so \e-^K means
    // "delete to start of line" in bash and zsh alike. Ctrl+K needs nothing:
    // forward kill-line is already the default in both.
    const lineEditChords: Record<string, string> = {
      'alt:ArrowLeft': '\x1bb',
      'alt:ArrowRight': '\x1bf',
      'ctrl:KeyU': '\x1b-\x0b',
    };
    t.attachCustomKeyEventHandler((ev) => {
      // The handler also sees keyup and keypress. Acting on all three would
      // send the bytes three times for one press.
      if (ev.type !== 'keydown') return true;
      // Alt+Z, as in the editor (and in VS Code's terminal).
      if (matchesKey(ev, 'editor.action.toggleWordWrap')) {
        ev.preventDefault();
        ev.stopPropagation();
        toggleTermWrap(chat ? 'chat' : 'terminal');
        return false;
      }
      // Cmd+F (mac) or Ctrl+F (elsewhere) opens find here. Cancelled before
      // xterm or the page sees it, otherwise the browser's own find bar opens.
      if ((mac ? ev.metaKey && !ev.ctrlKey : ev.ctrlKey && !ev.metaKey) && !ev.shiftKey && !ev.altKey && ev.code === 'KeyF') {
        ev.preventDefault();
        ev.stopPropagation();
        openFind();
        return false;
      }
      // Ctrl+Shift+C / Ctrl+Shift+V copy and paste off the Mac, as in VS Code
      // and most Linux terminals; plain Ctrl+C has to stay the interrupt.
      // Paste is left to the browser's own paste event on xterm's textarea
      // (no clipboard permission needed): returning false only stops xterm
      // from sending ^V to the shell.
      if (!mac && ev.ctrlKey && ev.shiftKey && !ev.altKey && !ev.metaKey && (ev.code === 'KeyC' || ev.code === 'KeyV')) {
        ev.stopPropagation();
        if (ev.code === 'KeyC') {
          ev.preventDefault();
          const sel = t.getSelection();
          if (sel) void toClipboard(sel);
        }
        return false;
      }
      // A full-screen program owns its own keymap: Ctrl+U is half a page up in
      // vim and less, and an escape-prefixed word motion would drop vim out of
      // insert mode. Only the shell prompt gets the rewrite — anything drawing
      // on the alternate buffer keeps the standard sequences.
      if (t.buffer.active.type !== 'normal') return true;
      if (ev.shiftKey || ev.metaKey) return true;
      const prefix = ev.altKey && !ev.ctrlKey ? 'alt:' : ev.ctrlKey && !ev.altKey ? 'ctrl:' : '';
      // Matched on `code` rather than `key`, because macOS composes Option and
      // a letter into a symbol: `key` for Option+U is a dead-key diaeresis.
      const seq = prefix ? lineEditChords[prefix + ev.code] : undefined;
      if (!seq) return true;
      // Returning false makes xterm bail out before its own preventDefault, so
      // cancelling the browser default is this handler's job.
      ev.preventDefault();
      ev.stopPropagation();
      lastInputAt = Date.now();
      send({ t: 'd', d: seq });
      return false;
    });

    // Any geometry change (panel drag, hotkey nudge, reveal) → refit; the
    // onResize above tells the pty so full-screen TUIs redraw correctly.
    const ro = new ResizeObserver(() => {
      if (!scroller || scroller.clientHeight === 0) return; // hidden: refit on reveal
      refit();
    });
    if (root.parentElement) ro.observe(root.parentElement);

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      clearTimeout(revealTimer);
      ro.disconnect();
      root?.removeEventListener('mousedown', onPress, true);
      ws?.close();
      t.dispose();
      term = null;
      fit = null;
      search = null;
    };
  });

  // Reveal → refit (display:none zeroes the geometry) + focus.
  $effect(() => {
    if (visible && term && fit) {
      requestAnimationFrame(() => {
        refit();
        term?.focus();
      });
    }
  });

  // Cmd/Ctrl+5 when the panel is already showing: no visibility change fires
  // the effect above, so the shell that is on screen takes focus on request.
  $effect(() => {
    const onFocus = () => { if (visible && takesFocus) term?.focus(); };
    window.addEventListener('gmd:focus-terminal', onFocus);
    return () => window.removeEventListener('gmd:focus-terminal', onFocus);
  });
</script>

<div class="term-wrap" class:hidden={!visible}>
  <div class="term-scroll" class:wide={!wrap} bind:this={scroller} onscroll={pinScrollbar} style:zoom={appZoom === 1 ? null : String(1 / appZoom)}>
    <div class="term" bind:this={root}></div>
  </div>
  {#if findOpen}
    <div class="term-find" role="search">
      <div class="find-box">
        <input
          bind:this={findInput}
          bind:value={findQuery}
          oninput={() => runFind('live')}
          onkeydown={onFindKey}
          placeholder="Find"
          spellcheck="false"
          aria-label="Find in terminal"
        />
        <button class="opt" class:on={findCase} title="Match Case" aria-pressed={findCase} onclick={() => { findCase = !findCase; runFind('live'); }}>Aa</button>
        <button class="opt" class:on={findWord} title="Match Whole Word" aria-pressed={findWord} onclick={() => { findWord = !findWord; runFind('live'); }}><u>ab</u></button>
        <button class="opt" class:on={findRegex} title="Use Regular Expression" aria-pressed={findRegex} onclick={() => { findRegex = !findRegex; runFind('live'); }}>.*</button>
      </div>
      <span class="find-count" class:none={!!findQuery && findResult.count === 0}>{findLabel}</span>
      <button class="nav" title="Previous Match (Shift+Enter)" disabled={!findResult.count} onclick={() => runFind('prev')}><i class="codicon codicon-arrow-up" aria-hidden="true"></i></button>
      <button class="nav" title="Next Match (Enter)" disabled={!findResult.count} onclick={() => runFind('next')}><i class="codicon codicon-arrow-down" aria-hidden="true"></i></button>
      <button class="nav" title="Close (Escape)" onclick={closeFind}><i class="codicon codicon-close" aria-hidden="true"></i></button>
    </div>
  {/if}
  {#if status === 'connecting'}
    <div class="term-status">connecting…</div>
  {/if}
  <!-- A strip along the bottom, not an overlay: whatever the shell printed on
       its way out is usually the reason it went, and covering that up is the
       whole problem being fixed. -->
  {#if exit?.detached}
    <div class="term-exit">This view was detached. The chat keeps running. <button type="button" class="term-again" onclick={() => { exit = null; status = 'connecting'; attempt++; }}>Reconnect</button></div>
  {:else if exit}
    <div class="term-exit" class:bad={exit.lost || exit.signal !== 0 || exit.code !== 0}>{exitNote}</div>
  {/if}
</div>

<style>
  .term-again { margin-left: 6px; padding: 1px 8px; border: 1px solid #404040; border-radius: 4px; background: #272727; color: #c5c8c6; font: inherit; cursor: pointer; }
  .term-wrap {
    position: absolute;
    inset: 0;
    overflow: hidden;
    background: #1e1e1e;
  }
  .term-wrap.hidden {
    display: none;
  }
  .term-scroll {
    position: absolute;
    inset: 0 0 0 8px;
    overflow: hidden;
  }
  .term-scroll.wide {
    overflow-x: auto;
    overscroll-behavior-x: contain;
  }
  .term {
    height: 100%;
  }
  .term :global(.xterm-scrollable-element > .scrollbar.vertical),
  .term :global(.xterm-decoration-overview-ruler) {
    transform: translateX(var(--bar-shift, 0));
  }
  .term :global(.xterm) {
    height: 100%;
  }
  /* The strip below the last whole row; xterm paints it black. */
  .term :global(.xterm .xterm-viewport) {
    background-color: transparent;
  }
  .term-find {
    position: absolute;
    top: 0;
    right: 24px;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 6px;
    background: #252526;
    border: 1px solid #454545;
    border-top: none;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
    font-size: 12px;
    color: #cccccc;
  }
  .find-box {
    display: flex;
    align-items: center;
    background: #3c3c3c;
    border: 1px solid #3c3c3c;
    border-radius: 2px;
  }
  .find-box:focus-within {
    border-color: #007fd4;
  }
  .find-box input {
    width: 200px;
    background: transparent;
    border: none;
    outline: none;
    color: #cccccc;
    font: inherit;
    padding: 3px 6px;
  }
  .term-find button {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 3px;
    color: #cccccc;
    cursor: pointer;
    font: inherit;
    min-width: 22px;
    height: 22px;
    padding: 0 3px;
  }
  .term-find button:hover:not(:disabled) {
    background: rgba(90, 93, 94, 0.31);
  }
  .term-find button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .term-find .opt.on {
    background: rgba(36, 137, 219, 0.51);
    border-color: #007acc;
  }
  .find-count {
    min-width: 64px;
    padding: 0 4px;
    white-space: nowrap;
  }
  .find-count.none {
    color: #f48771;
  }
  .term-exit {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 3px 10px;
    font-size: 12px;
    color: #949494;
    background: rgba(35, 35, 35, 0.92);
    border-top: 1px solid #404040;
    z-index: 3;
  }
  .term-exit.bad {
    color: #ff7b72;
  }
  .term-status {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    color: #949494;
    background: rgba(30, 30, 30, 0.85);
    z-index: 2;
  }
</style>
