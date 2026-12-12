<script lang="ts">
  import { fileIconUrl, folderIconUrl } from '../../lib/file-icons';
  import { replaceRegex, replacementAt } from '../../lib/search-replace';
  import { makeHistory } from '../../lib/search-history';
  import { tick } from 'svelte';
  import { labelSuffix } from '../../lib/keybindings.svelte';
  import { toClipboard } from '../../lib/clipboard';
  // Workspace search, VS Code layout, backed by the streamed /api/search
  // ripgrep endpoint. Results are rendered as they arrive rather than after
  // the scan completes — the reason the endpoint streams at all.
  import { IGNORED_HELP, searchParams, streamSearch, type SearchDone, type SearchOpts } from '../../lib/search-stream';
  type OpenFn = (path: string, line: number, col?: [number, number]) => void;
  let {
    onOpen,
    onOpenSide,
    onOpenEditor,
    folder = '',
    rootInfo = null,
  }: {
    onOpen: OpenFn;
    // "Open to the Side" in the result menu; absent hides the item.
    onOpenSide?: OpenFn;
    onOpenEditor?: (o: SearchOpts) => void;
    folder?: string;
    // For Copy Path, which gives the absolute path as VS Code's does.
    rootInfo?: { root: string; sep: string } | null;
  } = $props();

  // off/len/more describe a long line cut to a window; see HitExtra.
  type Hit = { line: number; text: string; cols: [number, number][]; off?: number; len?: number; more?: number };
  // cut: the server stopped at its per-file cap; the file has more matches.
  type FileHits = { path: string; hits: Hit[]; cut?: boolean };
  const DEFAULT_LIMIT = 2000;
  const MAX_LIMIT = 20000;

  // The last query and its options survive a reload, as VS Code restores its
  // search view. Read once here, written back by the effect below.
  const STATE_KEY = 'ghmd.searchState';
  const saved = ((): Record<string, unknown> => {
    try { return JSON.parse((typeof localStorage !== 'undefined' ? localStorage.getItem(STATE_KEY) : null) ?? '{}') ?? {}; } catch { return {}; }
  })();
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  let query = $state(str(saved.query));
  let include = $state(str(saved.include));
  let matchCase = $state(saved.matchCase === true);
  let wholeWord = $state(saved.wholeWord === true);
  let useRegex = $state(saved.useRegex === true);
  // Persisted: the usual reason to want it (searching a gitignored tmp/ folder)
  // outlives a reload.
  const IGNORED_KEY = 'ghmd.searchIgnored';
  const IGNORED_TIP = IGNORED_HELP;
  let includeIgnored = $state((typeof localStorage !== 'undefined' ? localStorage.getItem(IGNORED_KEY) : null) === '1');
  function setIgnored(on: boolean) {
    includeIgnored = on;
    try { localStorage.setItem(IGNORED_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  }

  // Replace row and the filter fields fold away like VS Code's chevron and
  // "..." toggles; both remember their state so a reload keeps the layout.
  const REPLACE_KEY = 'ghmd.searchReplaceOpen';
  const FILTERS_KEY = 'ghmd.searchFiltersOpen';
  const readFlag = (k: string, dflt: boolean) => {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null;
    return v === null ? dflt : v === '1';
  };
  const saveFlag = (k: string, on: boolean) => { try { localStorage.setItem(k, on ? '1' : '0'); } catch { /* private mode */ } };
  let replaceOpen = $state(readFlag(REPLACE_KEY, false));
  let filtersOpen = $state(readFlag(FILTERS_KEY, true));
  let replaceText = $state(str(saved.replaceText));
  let keepCase = $state(saved.keepCase === true);
  let exclude = $state(str(saved.exclude));
  $effect(() => {
    const v = JSON.stringify({ query, include, exclude, matchCase, wholeWord, useRegex, replaceText, keepCase });
    try { localStorage.setItem(STATE_KEY, v); } catch { /* private mode */ }
  });
  let replacing = $state(false);
  let notice = $state<string | null>(null);

  // Raw: thousands of hits deep-proxied for nothing. run() publishes new
  // objects for whatever changed.
  let files = $state.raw<FileHits[]>([]);
  let total = $state(0);
  let truncated = $state(false);
  let done = $state<SearchDone | null>(null);
  // Result cap for the next run; 0 means the server default. Raised by the
  // "search again showing up to" button, reset by any query or option change.
  let limit = $state(0);
  const nextLimit = $derived((done?.limit ?? DEFAULT_LIMIT) < 10000 ? 10000 : MAX_LIMIT);
  let running = $state(false);
  let error = $state<string | null>(null);
  let collapsed = $state<Record<string, boolean>>({});

  let input: HTMLInputElement | null = null;
  let ctrl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // Any option change re-runs the search. A stale result set sitting under a
  // freshly-toggled "match case" is worse than paying for a re-scan.
  $effect(() => {
    query;
    include;
    exclude;
    matchCase;
    wholeWord;
    useRegex;
    includeIgnored;
    limit = 0;
    schedule();
  });

  $effect(() => {
    const onFocus = (e: Event) => {
      const d = (e as CustomEvent).detail as { seed?: string; replace?: boolean; include?: string } | undefined;
      if (d?.seed) query = d.seed;
      if (d?.replace && !replaceOpen) { replaceOpen = true; saveFlag(REPLACE_KEY, true); }
      if (d?.include != null) { include = d.include; filtersOpen = true; }
      input?.focus();
      input?.select();
    };
    window.addEventListener('gmd:focus-search', onFocus);
    return () => window.removeEventListener('gmd:focus-search', onFocus);
  });

  // The search editor opens with the panel's query: the one the shown results
  // came from when there are results, else whatever the box holds.
  function editorOpts(): SearchOpts {
    return {
      q: ranWith?.q ?? query.trim(),
      matchCase: ranWith?.matchCase ?? matchCase,
      word: ranWith?.word ?? wholeWord,
      regex: ranWith?.regex ?? useRegex,
      include,
      exclude,
      ignored: includeIgnored,
    };
  }
  function openInEditor() { onOpenEditor?.(editorOpts()); }
  $effect(() => {
    const onAsk = (e: Event) => {
      const o = editorOpts();
      if (!onOpenEditor || !o.q) return;
      e.preventDefault();
      onOpenEditor(o);
    };
    window.addEventListener('gmd:open-search-editor', onAsk);
    return () => window.removeEventListener('gmd:open-search-editor', onAsk);
  });

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, 220);
  }

  async function run(keepNotice = false) {
    if (!keepNotice) notice = null;
    cursor = null;
    // Abort first: the server kills its rg on request close, so a fast typist
    // never leaves a pile of scans running behind the current one.
    ctrl?.abort();
    const q = query.trim();
    files = [];
    total = 0;
    truncated = false;
    done = null;
    error = null;
    if (!q) {
      ranWith = null;
      running = false;
      return;
    }

    const c = new AbortController();
    ctrl = c;
    running = true;
    ranWith = { q, matchCase, word: wholeWord, regex: useRegex };

    const params = searchParams(
      { q, matchCase, word: wholeWord, regex: useRegex, include, exclude, ignored: includeIgnored, limit: limit || undefined },
      folder,
    );
    // A bigger cap means thousands of files; past the first 200 they start
    // folded so the list stays scrollable.
    const foldPast = limit > DEFAULT_LIMIT ? 200 : Infinity;

    // Results accumulate in plain objects. A flush publishes a new outer array
    // but re-copies only the files that grew since the last one (in practice
    // just the current file), so a 20,000-hit stream is not copied whole
    // every 100 ms.
    const acc: FileHits[] = [];
    const shown: FileHits[] = [];
    let cur: FileHits | null = null;
    let dirtyFrom = 0;
    let fold: Record<string, boolean> | null = null;
    let count = 0;
    let lastFlush = 0;
    const flush = (force: boolean) => {
      const now = performance.now();
      if (!force && now - lastFlush < 100) return;
      lastFlush = now;
      for (let i = dirtyFrom; i < acc.length; i++) shown[i] = { ...acc[i], hits: acc[i].hits.slice() };
      dirtyFrom = Math.max(0, acc.length - 1);
      files = shown.slice();
      total = count;
      if (fold) { collapsed = { ...collapsed, ...fold }; fold = null; }
    };

    await streamSearch(params, {
      onFile: (path) => {
        cur = { path, hits: [] };
        acc.push(cur);
        if (acc.length > foldPast) (fold ??= {})[path] = true;
      },
      onHit: (line, text, cols, x) => {
        if (!cur) return;
        cur.hits.push({ line, text, cols, off: x.off, len: x.len, more: x.more });
        count++;
      },
      onCut: (path) => {
        const i = acc.findIndex((f) => f.path === path);
        if (i < 0) return;
        acc[i].cut = true;
        dirtyFrom = Math.min(dirtyFrom, i);
      },
      onChunk: () => flush(false),
      onDone: (_t, d) => {
        flush(true);
        truncated = d.truncated;
        done = d;
        // Logged once a search settles, not per keystroke of search-on-type.
        if (histTimer) clearTimeout(histTimer);
        const inc = include, exc = exclude;
        histTimer = setTimeout(() => { qHist.push(q); incHist.push(inc); excHist.push(exc); }, 1000);
      },
      onError: (msg) => { error = msg; },
    }, c.signal);
    if (ctrl === c) {
      ctrl = null;
      running = false;
    }
  }

  // The query the results on screen came from. Replace has to address those
  // results, not whatever the box says now while a re-scan is still pending.
  let ranWith = $state<{ q: string; matchCase: boolean; word: boolean; regex: boolean } | null>(null);

  const previewRe = $derived(
    replaceOpen && ranWith ? replaceRegex(ranWith.q, { matchCase: ranWith.matchCase, word: ranWith.word, regex: ranWith.regex }) : null,
  );

  // In-app rather than window.confirm, which blocks the page, cannot be
  // styled and is suppressed outright once a browser offers "don't ask again".
  let confirmAsk = $state<{ text: string; resolve: (ok: boolean) => void } | null>(null);
  let confirmOk = $state<HTMLButtonElement | null>(null);
  function askReplace(text: string): Promise<boolean> {
    return new Promise((res) => {
      confirmAsk = { text, resolve: (ok) => { confirmAsk = null; res(ok); } };
      void tick().then(() => confirmOk?.focus());
    });
  }

  async function doReplace(list: FileHits[], ask: boolean) {
    if (!ranWith || replacing || running) return;
    const n = list.reduce((a, f) => a + f.hits.reduce((b, h) => b + h.cols.length, 0), 0);
    if (!n) return;
    if (ask && !(await askReplace(`Replace ${n} occurrence${n === 1 ? '' : 's'} across ${list.length} file${list.length === 1 ? '' : 's'} with "${replaceText}"?`))) return;
    repHist.push(replaceText);
    replacing = true;
    notice = null;
    try {
      const res = await fetch('/api/replace', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          q: ranWith.q, case: ranWith.matchCase, word: ranWith.word, regex: ranWith.regex,
          replace: replaceText, preserveCase: keepCase,
          files: list.map((f) => ({ path: f.path, hits: f.hits.map((h) => ({ line: h.line, cols: h.cols })) })),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { error = body?.error ?? `HTTP ${res.status}`; return; }
      const skipped = (body.files ?? []).reduce((a: number, f: any) => a + (f.skipped ?? 0), 0);
      notice = `Replaced ${body.replaced} occurrence${body.replaced === 1 ? '' : 's'}` + (skipped ? `; ${skipped} skipped because the file changed since the search` : '');
      // No focus event follows a write this window made, so open tabs are
      // told to re-check the disk: clean ones reload, dirty ones get the
      // "changed on disk" banner instead of being overwritten.
      window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    } finally {
      replacing = false;
    }
    run(true);
  }

  // Leading indentation is dead width in a 200px sidebar, so it is trimmed —
  // and the match offsets shift with it or every highlight lands wrong.
  // A cut line's text is a window starting at off while cols address the
  // whole line, so cols shift by off first (replace still sends them unshifted).
  // A match far into its line (minified code, the server's 80-char lead on a
  // cut line) would sit past the panel's right edge, so the front is dropped
  // to a few chars of context before the first match, as VS Code does.
  const FRONT_KEEP = 8;
  function segs(h: Hit) {
    const off = h.off ?? 0;
    let lead = off ? 0 : h.text.length - h.text.trimStart().length;
    const first = h.cols.length ? Math.max(0, h.cols[0][0] - off) : 0;
    const trimmed = first - lead > FRONT_KEEP * 2;
    if (trimmed) lead = first - FRONT_KEEP;
    const text = h.text.slice(lead);
    const out: { t: string; hit: boolean; rep?: string | null; cut?: boolean }[] = [];
    if (off || trimmed) out.push({ t: '…', hit: false, cut: true });
    const opts = { matchCase: !!ranWith?.matchCase, word: !!ranWith?.word, regex: !!ranWith?.regex, preserveCase: keepCase };
    let i = 0;
    for (const [c0, c1] of h.cols) {
      const s0 = Math.max(0, c0 - off);
      const e0 = Math.min(h.text.length, c1 - off);
      if (e0 <= s0) continue;
      const s = Math.max(0, s0 - lead);
      const e = Math.max(0, e0 - lead);
      if (e <= i) continue;
      if (s > i) out.push({ t: text.slice(i, s), hit: false });
      out.push({
        t: text.slice(s, e),
        hit: true,
        rep: previewRe ? replacementAt(h.text, s0, e0, previewRe, replaceText, opts) : undefined,
      });
      i = e;
    }
    if (i < text.length) out.push({ t: text.slice(i), hit: false });
    return out;
  }

  const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const dirOf = (p: string) => {
    const i = p.lastIndexOf('/');
    return i === -1 ? '' : p.slice(0, i);
  };

  const TREE_KEY = 'ghmd.searchTree';
  let asTree = $state((typeof localStorage !== 'undefined' ? localStorage.getItem(TREE_KEY) : null) !== '0');
  function setTree(on: boolean) {
    asTree = on;
    try { localStorage.setItem(TREE_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  }
  let foldedDirs = $state<Record<string, boolean>>({});

  interface DirNode { parts: string[]; dir: string; items: FileHits[]; kids: DirNode[]; hits: number }

  // A real hierarchy, one node per path segment, with single-child chains
  // squashed into one "src / lib" row. Grouping by whole folder string instead
  // put every folder at the same level, which in a large workspace is a flat
  // list of long paths wearing a chevron.
  function buildDirTree(list: FileHits[]): DirNode {
    const root: DirNode = { parts: [], dir: '', items: [], kids: [], hits: 0 };
    for (const f of list) {
      const d = dirOf(f.path);
      const segs = d ? d.split('/') : [];
      let node = root;
      for (let i = 0; i < segs.length; i++) {
        const dir = segs.slice(0, i + 1).join('/');
        let kid = node.kids.find((k) => k.dir === dir);
        if (!kid) {
          kid = { parts: [segs[i]], dir, items: [], kids: [], hits: 0 };
          node.kids.push(kid);
        }
        node = kid;
      }
      node.items.push(f);
    }
    squashDirs(root);
    countHits(root);
    return root;
  }

  function squashDirs(n: DirNode) {
    while (n.dir && !n.items.length && n.kids.length === 1) {
      const only = n.kids[0];
      n.parts = [...n.parts, ...only.parts];
      n.dir = only.dir;
      n.items = only.items;
      n.kids = only.kids;
    }
    for (const k of n.kids) squashDirs(k);
  }

  // A folder's count is everything beneath it, so a collapsed row still says
  // how much it is hiding.
  function countHits(n: DirNode): number {
    n.hits = n.items.reduce((s, f) => s + f.hits.length, 0) + n.kids.reduce((s, k) => s + countHits(k), 0);
    return n.hits;
  }

  // Insertion order, deliberately unsorted: results stream in as ripgrep finds
  // them, and re-sorting on every arrival would make rows jump under the
  // cursor mid-scan.
  // Sort by path is applied only once the scan settles, for the same reason.
  const SORT_KEY = 'ghmd.searchSortPath';
  let sortPath = $state((typeof localStorage !== 'undefined' ? localStorage.getItem(SORT_KEY) : null) === '1');
  function setSort(on: boolean) {
    sortPath = on;
    try { localStorage.setItem(SORT_KEY, on ? '1' : '0'); } catch { /* private mode */ }
  }
  const byPath = (a: FileHits, b: FileHits) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const shown = $derived(sortPath && !running ? files.slice().sort(byPath) : files);
  const tree = $derived(buildDirTree(shown));

  function eachDir(n: DirNode, out: string[] = []): string[] {
    for (const k of n.kids) { out.push(k.dir); eachDir(k, out); }
    return out;
  }

  // The header button cycles like VS Code's: everything open → files folded
  // (folders stay open, so the file list shows) → top-level folders folded →
  // everything open again. The step is read off the current state rather than
  // counted, so manual folding in between never desyncs it.
  type FoldStep = 'files' | 'roots' | 'open';
  const allFilesShut = $derived(files.length > 0 && files.every((f) => collapsed[f.path]));
  const rootsShut = $derived(
    asTree && tree.kids.length > 0 && tree.kids.every((k) => foldedDirs[k.dir]),
  );
  const nextFold = $derived<FoldStep>(
    rootsShut || (allFilesShut && !(asTree && tree.kids.length)) ? 'open' : allFilesShut ? 'roots' : 'files',
  );
  const foldLabel = $derived(
    nextFold === 'open' ? 'Expand all' : nextFold === 'roots' ? 'Collapse folders' : 'Collapse files',
  );

  function toggleAll() {
    // Read the step once: nextFold is derived from collapsed, so after the
    // assignment below it already names the following step.
    const step = nextFold;
    if (step === 'open') {
      foldedDirs = {};
      collapsed = {};
      return;
    }
    const c: Record<string, boolean> = {};
    for (const f of files) c[f.path] = true;
    collapsed = c;
    if (step === 'files') {
      foldedDirs = {};
      return;
    }
    const fd: Record<string, boolean> = {};
    for (const k of tree.kids) fd[k.dir] = true;
    foldedDirs = fd;
  }

  // Result cursor: F4 / Shift+F4 and the arrow keys in the list move it. Keyed
  // by path and hit index so it survives a re-render.
  let cursor = $state<{ path: string; hi: number } | null>(null);
  let resultsEl: HTMLDivElement | null = null;
  const qHist = makeHistory('query');
  const incHist = makeHistory('include');
  const excHist = makeHistory('exclude');
  const repHist = makeHistory('replace');
  // Up / Down recall for the include, exclude and replace boxes.
  function histKey(e: KeyboardEvent, h: ReturnType<typeof makeHistory>, get: () => string, set: (v: string) => void) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const v = e.key === 'ArrowUp' ? h.prev(get()) : h.next();
    if (v == null) return;
    e.preventDefault();
    set(v);
  }
  let histTimer: ReturnType<typeof setTimeout> | null = null;

  // Every hit in on-screen order: tree order (folders, then files, as
  // dirTree renders) or the flat list.
  function flat(): { f: FileHits; hi: number }[] {
    const out: { f: FileHits; hi: number }[] = [];
    const add = (f: FileHits) => { for (let i = 0; i < f.hits.length; i++) out.push({ f, hi: i }); };
    const walk = (n: DirNode) => { for (const k of n.kids) walk(k); for (const f of n.items) add(f); };
    if (asTree) walk(tree); else for (const f of shown) add(f);
    return out;
  }

  // Move the cursor, unfolding whatever hides the row it lands on.
  async function move(dir: 1 | -1, open: boolean, keepFocus = false) {
    const all = flat();
    if (!all.length) return;
    let i = cursor ? all.findIndex((x) => x.f.path === cursor!.path && x.hi === cursor!.hi) : -1;
    i = i < 0 ? (dir > 0 ? 0 : all.length - 1) : (i + dir + all.length) % all.length;
    const { f, hi } = all[i];
    cursor = { path: f.path, hi };
    if (collapsed[f.path]) collapsed[f.path] = false;
    const fd = { ...foldedDirs };
    let changed = false;
    for (const d of Object.keys(fd)) if (fd[d] && f.path.startsWith(d + '/')) { fd[d] = false; changed = true; }
    if (changed) foldedDirs = fd;
    await tick();
    resultsEl?.querySelector('.shit.current')?.scrollIntoView({ block: 'nearest' });
    if (open) openCursor(keepFocus);
  }

  function openCursor(keepFocus: boolean) {
    if (!cursor) return;
    const f = files.find((x) => x.path === cursor!.path);
    const h = f?.hits[cursor.hi];
    if (!f || !h) return;
    onOpen(f.path, h.line, h.cols[0]);
    // The editor takes focus when it lands; Space (preview) wants it back.
    if (keepFocus) setTimeout(() => resultsEl?.focus(), 80);
  }

  $effect(() => {
    const onStep = (e: Event) => { move((e as CustomEvent).detail === -1 ? -1 : 1, true); };
    window.addEventListener('gmd:search-step', onStep);
    return () => window.removeEventListener('gmd:search-step', onStep);
  });

  function onResultsKey(e: KeyboardEvent) {
    if (e.target instanceof HTMLInputElement) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(e.key === 'ArrowDown' ? 1 : -1, false); }
    else if (e.key === 'Enter' && cursor) { e.preventDefault(); openCursor(false); }
    else if (e.key === ' ' && cursor) { e.preventDefault(); openCursor(true); }
    else if (e.key === 'Delete' && cursor) { e.preventDefault(); dismissHit(cursor.path, cursor.hi); }
  }

  function onQueryKey(e: KeyboardEvent) {
    if (e.key === 'Enter') { e.preventDefault(); run(); return; }
    if (e.key === 'ArrowDown' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); resultsEl?.focus(); move(1, false); return; }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const v = e.key === 'ArrowUp' ? qHist.prev(query) : qHist.next();
    if (v == null) return;
    e.preventDefault();
    query = v;
  }

  // Dismiss drops a hit or a whole file from the set, so replace-all then
  // applies to exactly what is left (VS Code's X on a result row).
  function dismissFile(path: string) {
    const f = files.find((x) => x.path === path);
    if (!f) return;
    files = files.filter((x) => x !== f);
    total -= f.hits.length;
    if (cursor?.path === path) cursor = null;
  }
  function dismissHit(path: string, hi: number) {
    const f = files.find((x) => x.path === path);
    if (!f) return;
    if (f.hits.length === 1) { dismissFile(path); return; }
    files = files.map((x) => (x === f ? { ...f, hits: f.hits.filter((_, i) => i !== hi) } : x));
    total -= 1;
    if (cursor?.path === path && cursor.hi >= f.hits.length - 1) cursor = { path, hi: f.hits.length - 2 };
  }

  // Right-click menu on a file row (hi absent) or a match row, VS Code's
  // items. Copy formats like VS Code: the path, then "  line,col: text".
  let menu = $state<{ x: number; y: number; path: string; hi?: number } | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  function openMenu(e: MouseEvent, path: string, hi?: number) {
    e.preventDefault();
    if (hi != null) cursor = { path, hi };
    menu = { x: e.clientX, y: e.clientY, path, hi };
  }
  $effect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!(menuEl && e.target instanceof Node && menuEl.contains(e.target))) menu = null; };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') menu = null; };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey); };
  });
  // Keep the menu on screen: flip above / left of the pointer when it would overflow.
  $effect(() => {
    const m = menu, el = menuEl;
    if (!m || !el) return;
    const gap = 8;
    const top = m.y + el.offsetHeight > window.innerHeight - gap ? Math.max(gap, m.y - el.offsetHeight) : m.y;
    el.style.top = `${top}px`;
    el.style.left = `${Math.max(gap, Math.min(m.x, window.innerWidth - el.offsetWidth - gap))}px`;
  });
  const absPath = (rel: string) =>
    !rootInfo || rel.startsWith('/') ? rel : rootInfo.root + rootInfo.sep + rel.split('/').join(rootInfo.sep);
  const hitLine = (h: Hit) => `  ${h.line},${(h.cols[0]?.[0] ?? 0) + 1}: ${h.off ? '…' : ''}${h.text}`;
  const fileText = (f: FileHits) => [f.path, ...f.hits.map(hitLine)].join('\n');
  async function menuAct(act: 'side' | 'copy' | 'path' | 'all' | 'dismiss' | 'replace') {
    const m = menu;
    menu = null;
    if (!m) return;
    const f = files.find((x) => x.path === m.path);
    if (!f) return;
    const h = m.hi != null ? f.hits[m.hi] : undefined;
    if (act === 'side') { const t = h ?? f.hits[0]; if (t) onOpenSide?.(f.path, t.line, t.cols[0]); }
    else if (act === 'copy') await toClipboard(h ? hitLine(h).trimStart() : fileText(f));
    else if (act === 'path') await toClipboard(absPath(f.path));
    else if (act === 'all') await toClipboard(flatFiles().map(fileText).join('\n\n'));
    else if (act === 'dismiss') { if (m.hi != null) dismissHit(f.path, m.hi); else dismissFile(f.path); }
    else if (act === 'replace') doReplace(h ? [{ path: f.path, hits: [h] }] : [f], false);
    resultsEl?.focus();
  }
  // Files in on-screen order, for Copy All.
  function flatFiles(): FileHits[] {
    const out: FileHits[] = [];
    const walk = (n: DirNode) => { for (const k of n.kids) walk(k); out.push(...n.items); };
    if (asTree) walk(tree); else out.push(...shown);
    return out;
  }

  function clearSearch() {
    query = '';
    files = [];
    total = 0;
    truncated = false;
    error = null;
    input?.focus();
  }
</script>

<div class="spanel">
  <div class="sbar">
    <span class="sbar-label">Search</span>
    <span class="sbar-gap"></span>
    {#if running}
      <span class="sbar-sub">searching…</span>
    {:else if query.trim() && !error}
      <span class="sbar-sub">{total}{truncated ? '+' : ''} in {files.length} file{files.length === 1 ? '' : 's'}</span>
    {/if}
  </div>

  <div class="sfields">
    <div class="srow">
    <button
      type="button"
      class="srep-toggle"
      title={replaceOpen ? 'Hide replace' : 'Toggle replace'}
      aria-label="Toggle replace"
      aria-expanded={replaceOpen}
      onclick={() => { replaceOpen = !replaceOpen; saveFlag(REPLACE_KEY, replaceOpen); }}
    >
      <svg class="chev" class:open={replaceOpen} viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5z" /></svg>
    </button>
    <div class="scol">
    <div class="sinput">
      <input
        bind:this={input}
        bind:value={query}
        placeholder="Search"
        spellcheck="false"
        autocomplete="off"
        onkeydown={onQueryKey}
        oninput={() => qHist.reset()}
        title="Up / Down: search history. Ctrl+Down: jump to results"
      />
      <span class="sopts">
        <button type="button" class:on={matchCase} title="Match case" onclick={() => (matchCase = !matchCase)}>Aa</button>
        <button type="button" class:on={wholeWord} title="Match whole word" onclick={() => (wholeWord = !wholeWord)}>ab</button>
        <button type="button" class:on={useRegex} title="Use regular expression" onclick={() => (useRegex = !useRegex)}>.*</button>
      </span>
    </div>
    {#if replaceOpen}
      <div class="sreplace">
        <div class="sinput">
          <input
            bind:value={replaceText}
            placeholder="Replace"
            spellcheck="false"
            autocomplete="off"
            onkeydown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doReplace(files, true); return; }
              histKey(e, repHist, () => replaceText, (v) => (replaceText = v));
            }}
            oninput={() => repHist.reset()}
            title="Up / Down: replace history. Ctrl+Enter: replace all"
          />
          <span class="sopts">
            <button type="button" class:on={keepCase} title="Preserve case" onclick={() => (keepCase = !keepCase)}>AB</button>
          </span>
        </div>
        <button
          type="button"
          class="sv-icon srep-all"
          title="Replace all (Ctrl+Enter)"
          aria-label="Replace all"
          disabled={!files.length || running || replacing}
          onclick={() => doReplace(files, true)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h5v4h-5z" /><path d="M8.5 9.5h5v4h-5z" /><path d="M10 3.5h3.5V7" /><path d="M12 5.5l1.5 1.5L15 5.5" /></svg>
        </button>
      </div>
    {/if}
    </div>
    </div>
    <div class="sfilter-bar">
      <button
        type="button"
        class="sv-icon"
        class:on={filtersOpen}
        title="Toggle search details"
        aria-label="Toggle search details"
        aria-expanded={filtersOpen}
        onclick={() => { filtersOpen = !filtersOpen; saveFlag(FILTERS_KEY, filtersOpen); }}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="12.5" cy="8" r="1" /></svg>
      </button>
    </div>
    {#if filtersOpen}
    <label class="sflabel" for="sglob-inc">files to include</label>
    <input id="sglob-inc" class="sglob" bind:value={include} placeholder="e.g. *.ts, src/**/include" spellcheck="false" autocomplete="off" title="Up / Down: history" onkeydown={(e) => histKey(e, incHist, () => include, (v) => (include = v))} oninput={() => incHist.reset()} />
    <label class="sflabel" for="sglob-exc">files to exclude</label>
    <input id="sglob-exc" class="sglob" bind:value={exclude} placeholder="e.g. *.ts, src/**/exclude" spellcheck="false" autocomplete="off" title="Up / Down: history" onkeydown={(e) => histKey(e, excHist, () => exclude, (v) => (exclude = v))} oninput={() => excHist.reset()} />
    <label class="signored" title={IGNORED_TIP}>
      <input type="checkbox" checked={includeIgnored} onchange={(e) => setIgnored(e.currentTarget.checked)} />
      Include ignored files (.gitignore)
    </label>
    {/if}
  </div>
  {#if notice}<div class="smsg snotice">{notice}</div>{/if}

  {#if files.length}
    <div class="sviewbar">
      <button type="button" class:on={asTree} title="Group results by folder" onclick={() => setTree(true)}>Tree</button>
      <button type="button" class:on={!asTree} title="Flat list of files" onclick={() => setTree(false)}>List</button>
      <button type="button" class:on={sortPath} title={sortPath ? 'Sorted by path; click for the order found' : 'Sort by path (applied once the search finishes)'} onclick={() => setSort(!sortPath)}>A-Z</button>
      <span class="sv-gap"></span>
      {#if onOpenEditor}
        <button type="button" class="sv-icon" title={`Open in Search Editor${labelSuffix('search.action.openNewEditor')}`} aria-label="Open in Search Editor" onclick={openInEditor}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h7l3 3v8H3z" /><path d="M5.5 8h5M5.5 10.5h5" /></svg>
        </button>
      {/if}
      <button
        type="button"
        class="sv-icon"
        title={foldLabel}
        aria-label={foldLabel}
        onclick={toggleAll}
      >
        {#if nextFold === 'open'}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 7 8 3.4 12 7" /><path d="M4 9 8 12.6 12 9" /></svg>
        {:else}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.4 8 7l4-3.6" /><path d="M4 12.6 8 9l4 3.6" /></svg>
        {/if}
      </button>
      <button type="button" class="sv-icon" title="Search again" aria-label="Search again" onclick={() => run()}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2a4.8 4.8 0 1 0 4.6 6.1" /><path d="M8 1.2v4h4" /></svg>
      </button>
      <button type="button" class="sv-icon" title="Clear results" aria-label="Clear results" onclick={clearSearch}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
      </button>
    </div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="sresults" bind:this={resultsEl} tabindex="0" role="tree" aria-label="Search results" onkeydown={onResultsKey}>
    {#if error}
      <div class="smsg err">{error}</div>
    {:else if query.trim() && !running && files.length === 0}
      <div class="smsg">No results</div>
    {/if}
    {#snippet fileGroup(f: FileHits, showDir: boolean, depth: number)}
      <div class="sfile">
        <button type="button" class="sfile-head" style="padding-left: {6 + depth * 10}px" onclick={() => (collapsed[f.path] = !collapsed[f.path])} oncontextmenu={(e) => openMenu(e, f.path)}>
          <svg class="chev" class:open={!collapsed[f.path]} viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5z" /></svg>
          <img class="sicon" alt="" aria-hidden="true" src={fileIconUrl(baseOf(f.path))} />
          <span class="sfile-name">{baseOf(f.path)}</span>
          {#if showDir}<span class="sfile-dir">{dirOf(f.path)}</span>{/if}
          <span class="sfile-count" title={f.cut ? 'Only the first ' + f.hits.length + ' matches in this file are shown' : undefined}>{f.hits.length}{f.cut ? '+' : ''}</span>
        </button>
        {#if !running}
          <button type="button" class="srep-one sdismiss" title="Dismiss" aria-label="Dismiss" onclick={() => dismissFile(f.path)}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
          </button>
        {/if}
        {#if replaceOpen && ranWith}
          <button type="button" class="srep-one" title="Replace all in this file" aria-label="Replace all in this file" disabled={replacing || running} onclick={() => doReplace([f], false)}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h5v4h-5z" /><path d="M8.5 9.5h5v4h-5z" /><path d="M10 3.5h3.5V7" /><path d="M12 5.5l1.5 1.5L15 5.5" /></svg>
          </button>
        {/if}
        {#if !collapsed[f.path]}
          <ul class="shits" style="padding-left: {10 + depth * 10}px">
            {#each f.hits as h, hi (hi)}
              <li>
                <button type="button" class="shit" tabindex="-1" class:current={cursor?.path === f.path && cursor.hi === hi} onclick={() => { cursor = { path: f.path, hi }; onOpen(f.path, h.line, h.cols[0]); }} oncontextmenu={(e) => openMenu(e, f.path, hi)}>
                  <span class="shit-ln">{h.line}</span>
                  <span class="shit-text">{#each segs(h) as s}{#if s.cut}<span class="scut">{s.t}</span>{:else if s.hit && s.rep != null}<del>{s.t}</del><ins>{s.rep}</ins>{:else if s.hit}<mark>{s.t}</mark>{:else}{s.t}{/if}{/each}{#if h.len && (h.off ?? 0) + h.text.length < h.len}<span class="scut">…</span>{/if}</span>
                  {#if h.more}<span class="shit-more" title="Matches on this line past the shown part; open the file to see them">+{h.more} more on this line</span>{/if}
                </button>
                {#if !running}
                  <button type="button" class="srep-one sdismiss" title="Dismiss (Delete)" aria-label="Dismiss" onclick={() => dismissHit(f.path, hi)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
                  </button>
                {/if}
                {#if replaceOpen && ranWith}
                  <button type="button" class="srep-one" title="Replace" aria-label="Replace" disabled={replacing || running} onclick={() => doReplace([{ path: f.path, hits: [h] }], false)}>
                    <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h5v4h-5z" /><path d="M8.5 9.5h5v4h-5z" /><path d="M10 3.5h3.5V7" /><path d="M12 5.5l1.5 1.5L15 5.5" /></svg>
                  </button>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/snippet}
    <!-- Recursive: a folder renders its own children through the same snippet. -->
    {#snippet dirTree(node: DirNode, depth: number)}
      {#each node.kids as k (k.dir)}
        <div class="sdir">
          <button
            type="button"
            class="sfile-head sdir-head"
            style="padding-left: {6 + depth * 10}px"
            title={k.dir}
            onclick={() => (foldedDirs[k.dir] = !foldedDirs[k.dir])}
          >
            <svg class="chev" class:open={!foldedDirs[k.dir]} viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5z" /></svg>
            <img class="sicon" alt="" aria-hidden="true" src={folderIconUrl(k.parts[k.parts.length - 1], !foldedDirs[k.dir])} />
            <span class="sfile-name scrumbs">{#each k.parts as part, pi (pi)}{#if pi}<span class="scrumb-sep">/</span>{/if}{part}{/each}</span>
            <span class="sfile-count">{k.hits}</span>
          </button>
          {#if !foldedDirs[k.dir]}
            <div class="sdir-body">{@render dirTree(k, depth + 1)}</div>
          {/if}
        </div>
      {/each}
      {#each node.items as f (f.path)}{@render fileGroup(f, false, depth)}{/each}
    {/snippet}
    {#if asTree}
      {@render dirTree(tree, 0)}
    {:else}
      {#each shown as f (f.path)}{@render fileGroup(f, true, 0)}{/each}
    {/if}
    {#if truncated && done && !running}
      {#if done.timedOut}
        <div class="smsg">Stopped at the time limit; narrow the folder or files to include.</div>
      {:else if done.preempted}
        <div class="smsg">Stopped because newer searches took its slot. <button type="button" class="slink" onclick={() => run()}>Search again</button></div>
      {:else if done.limit < MAX_LIMIT}
        <div class="smsg">
          Showing the first {done.limit.toLocaleString()} results.
          <button type="button" class="slink" onclick={() => { limit = nextLimit; run(); }}>Search again showing up to {nextLimit.toLocaleString()}</button>
        </div>
      {:else}
        <div class="smsg">Showing the first {done.limit.toLocaleString()} results, the most a search returns; narrow the query.</div>
      {/if}
    {/if}
  </div>
</div>

{#if menu}
  <div class="ctx-menu" bind:this={menuEl} style="left: {menu.x}px; top: {menu.y}px" role="menu">
    {#if onOpenSide}
      <button type="button" role="menuitem" class="ctx-item" onclick={() => menuAct('side')}>Open to the Side</button>
      <div class="ctx-sep"></div>
    {/if}
    <button type="button" role="menuitem" class="ctx-item" onclick={() => menuAct('copy')}>Copy</button>
    <button type="button" role="menuitem" class="ctx-item" onclick={() => menuAct('path')}>Copy Path</button>
    <button type="button" role="menuitem" class="ctx-item" onclick={() => menuAct('all')}>Copy All</button>
    <div class="ctx-sep"></div>
    {#if replaceOpen && ranWith}
      <button type="button" role="menuitem" class="ctx-item" disabled={replacing || running} onclick={() => menuAct('replace')}>{menu.hi != null ? 'Replace' : 'Replace All'}</button>
    {/if}
    <button type="button" role="menuitem" class="ctx-item" disabled={running} onclick={() => menuAct('dismiss')}>Dismiss</button>
  </div>
{/if}
{#if confirmAsk}
  <div class="ovw-back">
    <div class="ovw" role="dialog" aria-modal="true" aria-label="Replace all">
      <div class="ovw-title">{confirmAsk.text}</div>
      <div class="ovw-btns">
        <button type="button" onclick={() => confirmAsk?.resolve(false)} onkeydown={(e) => { if (e.key === 'Escape') confirmAsk?.resolve(false); }}>Cancel</button>
        <button type="button" class="primary" bind:this={confirmOk} onclick={() => confirmAsk?.resolve(true)} onkeydown={(e) => { if (e.key === 'Escape') confirmAsk?.resolve(false); }}>Replace</button>
      </div>
    </div>
  </div>
{/if}

<style>
  /* Context menu and dialog: the explorer's look, copied (no shared component). */
  .ctx-menu {
    position: fixed;
    z-index: 100;
    background: #272727;
    border: 1px solid #404040;
    border-radius: 6px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
    padding: 4px;
    min-width: 180px;
  }
  .ctx-item {
    display: block;
    width: 100%;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 13px;
    text-align: left;
    padding: 4px 10px;
    border-radius: 4px;
    cursor: pointer;
  }
  .ctx-item:hover { background: #444444; }
  .ctx-item:disabled { color: #6e7681; cursor: default; }
  .ctx-item:disabled:hover { background: transparent; }
  .ctx-sep { height: 1px; margin: 4px 6px; background: rgba(127, 127, 127, 0.28); }
  .ovw-back {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.45);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 40;
  }
  .ovw {
    width: 380px;
    max-width: calc(100vw - 32px);
    background: #272727;
    border: 1px solid #505050;
    border-radius: 4px;
    padding: 12px 14px;
    color: #c5c8c6;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
    font-size: 13px;
    overflow-wrap: anywhere;
  }
  .ovw-title { margin-bottom: 12px; }
  .ovw-btns { display: flex; justify-content: flex-end; gap: 8px; }
  .ovw-btns button {
    background: #2d2d2d;
    border: 1px solid #505050;
    border-radius: 3px;
    color: #c5c8c6;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .ovw-btns button:hover { background: #3a3a3a; }
  .ovw-btns button.primary { background: #0e639c; border-color: #0e639c; color: #ffffff; }
  .ovw-btns button.primary:hover { background: #1177bb; }
  .spanel {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: #1e1e1e;
  }
  .sbar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 4px 12px;
  }
  .sbar-label {
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #949494;
  }
  .sbar-gap { flex: 1 1 auto; }
  .sbar-sub {
    font-size: 11px;
    color: #8a8a8a;
    white-space: nowrap;
  }
  .sfields {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 0 8px 6px 10px;
  }
  .sinput {
    display: flex;
    align-items: center;
    background: #1e1e1e;
    border: 1px solid #404040;
    border-radius: 4px;
  }
  .sinput:focus-within { border-color: #e58520; }
  .sinput input {
    flex: 1 1 auto;
    min-width: 0;
    padding: 3px 6px;
    border: none;
    background: transparent;
    color: #c5c8c6;
    font-size: 12px;
    outline: none;
  }
  .sopts {
    flex: 0 0 auto;
    display: flex;
    gap: 1px;
    padding-right: 2px;
  }
  .sopts button {
    width: 20px;
    height: 18px;
    padding: 0;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: #8a8a8a;
    font-size: 11px;
    font-family: ui-monospace, Menlo, monospace;
    cursor: pointer;
  }
  .sopts button:hover { background: #353535; color: #c5c8c6; }
  .sopts button.on {
    background: #3655b555;
    color: #c5c8c6;
    box-shadow: inset 0 0 0 1px #e58520;
  }
  .sglob {
    padding: 3px 6px;
    border: 1px solid #404040;
    border-radius: 4px;
    background: transparent;
    color: #c5c8c6;
    font-size: 12px;
    outline: none;
  }
  .sglob:focus { border-color: #e58520; }
  .signored { display: flex; align-items: center; gap: 6px; font-size: 12px; opacity: 0.85; cursor: pointer; user-select: none; }
  .signored input { margin: 0; accent-color: #e58520; }
  .sresults {
    flex: 1 1 0;
    min-height: 0;
    overflow: auto;
    padding-bottom: 8px;
  }
  .smsg {
    padding: 6px 12px;
    font-size: 12px;
    color: #949494;
  }
  .smsg.err { color: #f85149; white-space: pre-wrap; font-family: var(--mono, monospace); }
  .slink { background: none; border: 0; padding: 0; color: #4daafc; cursor: pointer; font: inherit; text-decoration: underline; }
  .scut { opacity: 0.55; }
  .shit-more { flex: 0 0 auto; margin-left: 6px; font-size: 11px; opacity: 0.6; white-space: nowrap; }
  .sfile-head {
    display: flex;
    align-items: center;
    gap: 4px;
    width: 100%;
    padding: 2px 8px 2px 4px;
    border: none;
    background: transparent;
    color: #c5c8c6;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .sfile-head:hover { background: #272727; }
  /* Same seat and size as the explorer's, so a result reads as the same file. */
  .sicon {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
  }
  .chev {
    flex: 0 0 auto;
    width: 12px;
    height: 12px;
    fill: #949494;
    transition: transform 0.1s linear;
  }
  .chev.open { transform: rotate(90deg); }
  .sfile-name {
    flex: 0 0 auto;
    max-width: 55%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .sfile-dir {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    text-align: left;
    font-size: 11px;
    color: #8a8a8a;
  }
  .sfile-count {
    flex: 0 0 auto;
    min-width: 16px;
    padding: 0 5px;
    border-radius: 8px;
    background: #353535;
    color: #949494;
    font-size: 10px;
    line-height: 15px;
    text-align: center;
  }
  .shits {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .shit {
    display: flex;
    align-items: baseline;
    gap: 6px;
    width: 100%;
    padding: 1px 8px 1px 20px;
    border: none;
    background: transparent;
    color: #949494;
    font-family: ui-monospace, Menlo, monospace;
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
  }
  .shit:hover { background: #272727; color: #c5c8c6; }
  .shit.current { background: #0e5a8f; color: #e0e0e0; }
  .sresults:focus { outline: none; }
  .sresults:focus .shit.current { box-shadow: inset 0 0 0 1px #007fd4; }
  /* Dismiss sits right of the replace button, which shifts left when shown. */
  .srep-one.sdismiss { right: 6px; }
  .sfile > .srep-one:not(.sdismiss) { right: 50px; }
  .shits li > .srep-one:not(.sdismiss) { right: 28px; }
  .shit-ln {
    flex: 0 0 auto;
    min-width: 26px;
    color: #8a8a8a;
    text-align: right;
  }
  .shit-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: pre;
  }
  mark {
    background: #3655b566;
    color: inherit;
    border-radius: 2px;
  }
  .sviewbar {
    display: flex;
    gap: 2px;
    padding: 2px 8px 4px;
    border-bottom: 1px solid #404040;
  }
  .sviewbar button {
    border: 1px solid #505050;
    border-radius: 3px;
    background: #2d2d2d;
    color: #949494;
    font-size: 10px;
    padding: 1px 7px;
    cursor: pointer;
  }
  .sviewbar button.on {
    background: #353535;
    color: #c5c8c6;
    border-color: #e58520;
  }
  .sdir-head { color: #c5c8c6; }
  .scrumb-sep { margin: 0 3px; color: #6a6a6a; }
  .sdir-body { padding-left: 12px; }
  /* Rows size to their own content and are only FLOORED at the panel width,
     so a long match extends the scroll region instead of being cut with an
     ellipsis — the thing that made a hit in minified or deeply indented code
     unreadable. Every clip below has to be lifted for that to work: an
     ellipsis anywhere inside leaves the scroller nothing to reveal. Results
     never wrap, like the Explorer tree; the app-wide wrap preference does not
     reach this panel. */
  .sresults { overflow-x: auto; }
  .sfile-head,
  .shit {
    width: max-content;
    min-width: 100%;
  }
  .sfile-name { max-width: none; }
  .sfile-dir {
    flex: 0 0 auto;
    direction: ltr;
    overflow: visible;
    text-overflow: clip;
  }
  .shit-text {
    flex: 0 0 auto;
    overflow: visible;
    text-overflow: clip;
  }

  .sv-gap { flex: 1; }
  .sv-icon {
    line-height: 0;
    padding: 2px;
  }
  .sv-icon svg {
    width: 13px;
    height: 13px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  /* Replace row, "..." filter toggle and per-row replace buttons. */
  .srow { display: flex; align-items: flex-start; gap: 2px; margin-left: -8px; }
  .scol { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
  .srep-toggle {
    flex: 0 0 auto;
    align-self: stretch;
    width: 16px;
    padding: 0;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: #c5c8c6;
    cursor: pointer;
    line-height: 0;
  }
  .srep-toggle:hover { background: #2a2d2e; }
  .sreplace { display: flex; align-items: center; gap: 4px; }
  .sreplace .sinput { flex: 1 1 auto; min-width: 0; }
  .sfields .sv-icon,
  .srep-one {
    border: none;
    border-radius: 3px;
    background: transparent;
    color: #c5c8c6;
    cursor: pointer;
    line-height: 0;
    padding: 3px;
  }
  .sfields .sv-icon:hover:not(:disabled),
  .srep-one:hover:not(:disabled) { background: #2a2d2e; }
  .sfields .sv-icon.on { background: #3a3d41; }
  .sfields .sv-icon:disabled,
  .srep-one:disabled { opacity: 0.4; cursor: default; }
  .sfilter-bar { display: flex; justify-content: flex-end; margin-top: -2px; }
  .sflabel { font-size: 11px; opacity: 0.75; margin-bottom: -2px; }
  .srep-one svg {
    width: 13px;
    height: 13px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .sfile,
  .shits li { position: relative; }
  .srep-one {
    position: absolute;
    top: 2px;
    right: 28px;
    display: none;
    background: #252526;
  }
  .shits li > .srep-one { right: 6px; top: 1px; }
  .sfile:hover > .srep-one,
  .shits li:hover > .srep-one,
  .srep-one:focus-visible { display: block; }
  del {
    background: #f8514933;
    color: inherit;
    text-decoration: line-through;
  }
  ins {
    background: #2ea04333;
    color: inherit;
    text-decoration: none;
  }
  .snotice { padding-top: 0; }
</style>
