<script lang="ts">
  // Commit graph for one repository: a row per commit, lanes drawn as SVG to
  // the left of it. Read-only on purpose — checking out and creating branches
  // already live in the ref picker, and a graph that also moves HEAD is a graph
  // you cannot click around in freely.

  import PickList, { type PickGroup } from './PickList.svelte';
  import { tick, untrack } from 'svelte';
  import { fileIconUrl, folderIconUrl } from '../../lib/file-icons';
  import { toClipboard } from '../../lib/clipboard';
  import { CURRENT_COLOR, CURRENT_LINE, LINE_COLORS, MAIN_COLOR, MAIN_LINE, layoutGraph, type GraphTip } from '../../lib/git-graph';
  import { LANE_W, PAD_X, ROW_H, dotPaths, edgesDown, laneX, linePaths, lineWidth, relativesOf, rowY, type Relative } from '../../lib/git-graph-draw';
  import { patchTabView, tabViewOf } from '../../lib/tab-view-state.svelte';

  type Commit = { sha: string; parents: string[]; author: string; date: string; refs: string[]; fullRefs?: string[]; subject: string };
  type FileChange = { status: string; path: string; from?: string };
  type Detail = { sha: string; author: string; email: string; date: string; parents: string[]; subject: string; body: string; files: FileChange[] };

  let {
    repo = '',
    root = '',
    viewKey = '',
    goTo = '',
    onGoTo,
    onOpenDiff,
    onOpenFile,
    onOpenAtRef,
  }: {
    repo?: string;
    // The workspace folder. `repo` is relative to it, so two workspaces can
    // hold the same one.
    root?: string;
    // Which tab this graph is hosted in, for the state the tab remembers on
    // its behalf: the open commit, the folders folded under it, and where both
    // scrollers were left.
    onOpenDiff: (repo: string, file: { path: string; staged: boolean; untracked?: boolean; base?: string; baseLabel?: string; to?: string; toLabel?: string }) => void;
    onOpenFile: (repo: string, path: string) => void;
    onOpenAtRef: (repo: string, path: string, sha: string, label: string) => void;
    viewKey?: string;
    // A commit another panel asks this graph to show. `onGoTo` takes the
    // request off the tab, so it runs once and can be asked again.
    goTo?: string;
    onGoTo?: () => void;
  } = $props();

  // What this tab remembered from last time. Read once, at construction: the
  // shell renders only a group's active tab and does so inside a `{#key}`, so
  // opening a file from the commit's list destroys this component outright.
  // Anything worth coming back to has to live outside it.
  const remembered = untrack(() => (viewKey ? tabViewOf(viewKey) : undefined));

  // git's empty tree. A root commit has no parent to diff against, and this is
  // the object git itself uses to mean "nothing was here before".
  const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
  const short = (s: string) => s.slice(0, 7);

  // Raw: always replaced, never changed in place, and a proxy around every
  // commit would cost more than the layout does.
  let commits = $state.raw<Commit[]>([]);
  // What the layout needs to know about branches. Fetched with the first page
  // and kept while more rows load, so that no shown row can change color.
  // `full` is the name with `refs/heads/` or `refs/remotes/` in front.
  type Tip = GraphTip & { full: string };
  type Refs = { tips: Tip[]; head: string; base: string };
  const NO_REFS: Refs = { tips: [], head: '', base: '' };
  let refs = $state.raw<Refs>(NO_REFS);
  let head = $state('');
  let truncated = $state(false);
  let error = $state('');
  let loading = $state(false);
  let seq = $state(0);

  let selected = $state(remembered?.sha ?? '');
  let detail = $state<Detail | null>(null);
  let detailError = $state('');

  // Derived, so that replacing the tab's `graph` object (a `goTo` request does)
  // does not reload the same repository and drop the loaded rows.
  const repoId = $derived(repo);

  // ---- Which branches the graph shows. No ticked branch means all of them, or
  // all local ones when `remotes` is off. Names are full (`refs/heads/main`).
  type Scope = { refs: string[]; remotes: boolean };
  const ALL: Scope = { refs: [], remotes: true };
  const scopeKey = $derived(`gmd-graph-branches:${root}:${repoId}`);
  let scope = $state.raw<Scope>(ALL);
  let dropNote = $state('');
  // First commit of the main line in the shown branches, for main line `full`.
  let mainEntry = $state.raw<{ full: string; sha: string } | null>(null);
  const scoped = $derived(!!scope.refs.length || !scope.remotes);
  function readScope(key: string): Scope {
    try {
      const s = JSON.parse(localStorage.getItem(key) ?? 'null');
      const names = Array.isArray(s?.refs) ? s.refs.filter((x: unknown) => typeof x === 'string') : [];
      return { refs: names, remotes: s?.remotes !== false };
    } catch {
      return ALL;
    }
  }
  function saveScope(s: Scope) {
    scope = s;
    try {
      if (!s.refs.length && s.remotes) localStorage.removeItem(scopeKey);
      else localStorage.setItem(scopeKey, JSON.stringify(s));
    } catch { /* the filter still works, it is just not remembered */ }
  }
  // Before the effect below, which loads with what this one has read.
  $effect(() => {
    scope = readScope(scopeKey);
    dropNote = '';
  });
  function scopeParams(qs: URLSearchParams): URLSearchParams {
    for (const ref of scope.refs) qs.append('ref', ref);
    if (!scope.refs.length && !scope.remotes) qs.set('scope', 'local');
    return qs;
  }
  // Ticked branches go in the body: hundreds of names do not fit in a URL.
  const askLog = (qs: URLSearchParams, signal?: AbortSignal) =>
    qs.has('ref') ? fetch('/api/git/log', { method: 'POST', body: qs, signal }) : fetch(`/api/git/log?${qs}`, { signal });

  $effect(() => {
    scopeKey;
    const r = repoId;
    seq;
    listLoad = load(r);
  });

  // The remembered commit is re-fetched rather than stored: a body and a file
  // list are cheap over a local socket, while a cached copy of either would
  // outlive the amend or rebase that invalidated it. A sha that no longer
  // resolves is quietly forgotten instead of reported — nobody asked for it
  // this time, they just came back to the tab.
  let restored = false;
  $effect(() => {
    const r = repo;
    if (restored || !r || !untrack(() => selected)) return;
    restored = true;
    void loadDetail(untrack(() => selected)).then((ok) => {
      if (ok) return;
      selected = '';
      detailError = '';
      patchTabView(viewKey, { sha: '' });
    });
  });

  // Checkout, commit and stage all announce themselves on one event rather than
  // being polled for; the graph is stale the moment any of them lands.
  $effect(() => {
    const bump = () => { seq++; };
    window.addEventListener('gmd:git-changed', bump);
    return () => window.removeEventListener('gmd:git-changed', bump);
  });

  // One page of the log. The lane layout below is recomputed over the whole
  // concatenated list, so a page boundary is invisible in the drawing: the
  // server's order is the same `--topo-order` walk either way.
  const PAGE = 400;
  // How many rows came from the paged walk. A pinned sha match is shown on
  // top but is not part of that walk, so it must not shift the next `skip`.
  let fetched = 0;
  let loadToken = 0;
  // What the loaded rows were asked for. Asking the same again is a refresh.
  let listKey = '';
  // The newest load of the first page, for code that needs the list in place.
  let listLoad: Promise<void> = Promise.resolve();
  async function listReady() {
    await tick();
    let seen;
    do {
      seen = listLoad;
      await seen;
    } while (seen !== listLoad);
    await tick();
  }

  // The search box's grammar: `message:` `author:` `path:` prefixes, values
  // optionally quoted, and anything else is message text. A bare hex word is
  // ALSO tried as a sha prefix, because pasting a sha is the commonest search.
  type Filter = { grep: string; author: string; path: string; sha: string };
  function parseQuery(q: string): Filter {
    const f: Filter = { grep: '', author: '', path: '', sha: '' };
    const plain: string[] = [];
    const re = /(?:(message|msg|author|path):)?(?:"([^"]*)"|(\S+))/gi;
    for (const m of q.matchAll(re)) {
      const key = (m[1] ?? '').toLowerCase();
      const val = m[2] ?? m[3] ?? '';
      if (!val) continue;
      if (key === 'author') f.author = val;
      else if (key === 'path') f.path = val;
      else if (key) f.grep = f.grep ? `${f.grep} ${val}` : val;
      else plain.push(val);
    }
    if (plain.length) {
      const text = plain.join(' ');
      f.grep = f.grep ? `${f.grep} ${text}` : text;
      if (plain.length === 1 && /^[0-9a-f]{4,40}$/i.test(text)) f.sha = text;
    }
    return f;
  }

  const NO_FILTER: Filter = { grep: '', author: '', path: '', sha: '' };
  const isEmpty = (f: Filter) => !(f.grep || f.author || f.path || f.sha);
  const sameFilter = (a: Filter, b: Filter) => JSON.stringify(a) === JSON.stringify(b);

  let query = $state('');
  // Two ways to search. Highlight (the default) marks the matches in the full
  // graph and never touches `commits`; Filter replaces the list with the
  // matches, and `applied` is what it asked for.
  let filterMode = $state(remembered?.graphFilter ?? false);
  let applied = $state<Filter>(NO_FILTER);
  const isFiltered = $derived(!!(applied.grep || applied.author || applied.path));
  // A message or author match has no parent rewriting, so lanes would only
  // draw lines to commits that are not in the list. Draw a flat list instead.
  const flat = $derived(!!(applied.grep || applied.author));
  const countNoun = $derived(
    (isFiltered ? 'match' : 'commit') + (commits.length === 1 && !truncated ? '' : isFiltered ? 'es' : 's'),
  );

  async function readRefs(r: string): Promise<Refs> {
    try {
      const res = await fetch(`/api/git/refs?repo=${encodeURIComponent(r)}`);
      if (!res.ok) return NO_REFS;
      const d = await res.json();
      return { tips: d.details ?? [], head: d.head ?? '', base: d.defaultBase ?? '' };
    } catch {
      return NO_REFS;
    }
  }

  const sameRows = (a: Commit[], b: Commit[]) =>
    a.length === b.length && a.every((c, i) => c.sha === b[i].sha && `${c.refs}` === `${b[i].refs}` && `${c.parents}` === `${b[i].parents}`);

  // Any saved file ends up here, because the event also covers the working tree.
  // So a refresh reads as many rows as were loaded, swaps them once, and leaves
  // the list alone when nothing in it changed.
  async function load(r: string, more = false) {
    // An empty repo id resolves server-side to the served root, which answers
    // with the workspace's own name and no commits — a graph that looks like a
    // real but empty repository. Say what actually happened instead.
    if (!r) {
      commits = [];
      head = '';
      truncated = false;
      error = 'No repository is anchored for this workspace — pick one from the repository button in the status bar.';
      return;
    }
    const token = ++loadToken;
    const f = untrack(() => applied);
    const names = more ? null : readRefs(r);
    loading = true;
    // A remembered branch may be gone, and the server refuses unknown names.
    if (names && untrack(() => scope.refs.length)) {
      const { tips } = await names;
      if (token !== loadToken) return;
      const have = new Set(tips.map((t) => t.full));
      const kept = scope.refs.filter((x) => have.has(x));
      if (tips.length && kept.length < scope.refs.length) {
        const gone = scope.refs.filter((x) => !have.has(x)).map(shortRef);
        dropNote = `${gone.join(', ')} no longer ${gone.length === 1 ? 'exists' : 'exist'}. ${kept.length ? 'Showing the other ticked branches.' : 'Showing all branches.'}`;
        saveScope(kept.length ? { ...scope, refs: kept } : ALL);
      }
    }
    const key = untrack(() => JSON.stringify([r, f, scope]));
    const refresh = !more && key === listKey;
    // A fully loaded list gets room for new commits, so it stays fully loaded.
    const wasCut = untrack(() => truncated);
    const keep = wasCut ? fetched : Math.ceil((fetched + 1) / PAGE) * PAGE;
    const want = more ? fetched + PAGE : refresh ? Math.max(PAGE, keep) : PAGE;
    try {
      let at = more ? fetched : 0;
      let d;
      let pin: Commit | null = null;
      let entry: typeof mainEntry = null;
      const page: Commit[] = [];
      do {
        const qs = new URLSearchParams({ repo: r, limit: String(Math.min(CHUNK, want - at)) });
        if (at) qs.set('skip', String(at));
        if (f.grep) qs.set('grep', f.grep);
        if (f.author) qs.set('author', f.author);
        if (f.path) qs.set('path', f.path);
        if (f.sha && !at) qs.set('sha', f.sha);
        untrack(() => scopeParams(qs));
        let main: string | undefined;
        if (names && !at && untrack(() => scoped)) {
          const { tips, base: usual } = await names;
          main = (tips.find((t) => t.name === pickedBase) ?? tips.find((t) => t.name === usual))?.full;
          if (main) qs.set('mainline', main);
        }
        const res = await askLog(qs);
        d = await res.json();
        // A newer load (another keystroke, a refresh) owns the list now.
        if (token !== loadToken) return;
        if (!res.ok) {
          error = d.error ?? `HTTP ${res.status}`;
          if (!more) commits = [];
          truncated = false;
          return;
        }
        pin ??= d.shaMatch ?? null;
        if (main && typeof d.mainEntry === 'string') entry = { full: main, sha: d.mainEntry };
        for (const c of d.commits as Commit[]) page.push(c);
        at += d.commits.length;
      } while (d.truncated && at < want);
      const newRefs = await names;
      if (token !== loadToken) return;
      const before = commits;
      if (more) {
        const seen = new Set(before.map((c) => c.sha));
        commits = [...before, ...page.filter((c) => !seen.has(c.sha))];
      } else {
        const next = pin ? [pin, ...page.filter((c) => c.sha !== pin.sha)] : page;
        if (newRefs && JSON.stringify(newRefs) !== JSON.stringify(refs)) refs = newRefs;
        if (JSON.stringify(entry) !== JSON.stringify(mainEntry)) mainEntry = entry;
        if (!refresh || !sameRows(before, next)) {
          const anchor = refresh && rowsEl && rowsEl.scrollTop > 0 ? before[topRow]?.sha : '';
          const past = anchor ? rowsEl!.scrollTop - topRow * ROW_H : 0;
          commits = next;
          // New commits come in on top; the rows being read stay in place.
          if (anchor) void tick().then(() => {
            const i = rowOf(anchor);
            if (rowsEl && i >= 0) rowsEl.scrollTop = i * ROW_H + past;
          });
        }
        listKey = key;
      }
      fetched = at;
      head = d.head ?? '';
      truncated = !!d.truncated;
      error = '';
    } catch (e) {
      if (token !== loadToken) return;
      error = e instanceof Error ? e.message : String(e);
      if (!more) commits = [];
    } finally {
      if (token === loadToken) loading = false;
    }
  }

  function loadMore() {
    if (loading || !truncated || !repo) return;
    void load(repo, true);
  }

  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  function applyQuery(now = false) {
    clearTimeout(searchTimer);
    const run = () => {
      const next = parseQuery(query);
      if (!filterMode) {
        if (!sameFilter(next, findFilter)) void runFind(next);
        return;
      }
      if (sameFilter(next, untrack(() => applied))) return;
      applyFilter(next);
    };
    if (now) run();
    else searchTimer = setTimeout(run, 350);
  }
  $effect(() => () => clearTimeout(searchTimer));

  function applyFilter(f: Filter) {
    applied = f;
    if (scoped) void runFind(f);
    else clearFind();
    if (rowsEl) rowsEl.scrollTop = 0;
    seq++;
  }

  // ---- Highlight mode. The server answers with each match's position in the
  // unfiltered walk; the rows and lanes are left exactly as they are.
  type Match = { sha: string; index: number };
  let findFilter: Filter = NO_FILTER;
  let findTurn = 0;
  // The server stops git when the request is dropped, so drop the outdated ones.
  let findStop = new AbortController();
  $effect(() => () => findStop.abort());
  let matches = $state.raw<Match[] | null>(null);
  let matchAt = $state(-1);
  let finding = $state(false);
  let findNote = $state('');
  const matchSet = $derived(new Set(matches?.map((m) => m.sha)));
  // Matches in branches that are not shown. The search itself covers them all.
  type Hidden = { sha: string; date: string; subject: string; branch: { name: string; full: string } | null; others: boolean };
  let hidden = $state.raw<Hidden[]>([]);
  let hiddenTotal = $state(0);
  let hiddenOpen = $state(false);

  function clearFind() {
    findTurn++;
    findStop.abort();
    findFilter = NO_FILTER;
    matches = null;
    hidden = [];
    hiddenTotal = 0;
    hiddenOpen = false;
    matchAt = -1;
    finding = false;
    findNote = '';
  }

  async function askPositions(f: Filter, signal?: AbortSignal) {
    const qs = new URLSearchParams({ repo, find: '1' });
    if (scoped && base) qs.set('mainline', base.full);
    if (f.grep) qs.set('grep', f.grep);
    if (f.author) qs.set('author', f.author);
    if (f.path) qs.set('path', f.path);
    if (f.sha) qs.set('sha', f.sha);
    const res = await askLog(scopeParams(qs), signal);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
    return d as { matches: Match[]; total: number; unreachable: string; hidden: Hidden[]; hiddenTotal: number };
  }

  // `quiet` re-reads the positions after the history changed, without moving
  // the reader. `stay` starts at the selected commit when that is a match.
  async function runFind(f: Filter, quiet = false, stay = false) {
    if (!quiet) {
      cancelJump();
      clearFind();
      findFilter = f;
    }
    if (isEmpty(f) || !repo) return;
    const turn = ++findTurn;
    findStop.abort();
    findStop = new AbortController();
    finding = true;
    try {
      // The load may drop a branch that is gone.
      if (scope.refs.length) await listReady();
      if (turn !== findTurn) return;
      const d = await askPositions(f, findStop.signal);
      if (turn !== findTurn) return;
      hidden = d.hidden;
      hiddenTotal = d.hiddenTotal;
      // The Filter mode lists its own matches; it only needs the hidden ones.
      if (filterMode) return;
      const current = (quiet && matches?.[matchAt]?.sha) || selected;
      matches = d.matches;
      findNote = '';
      const keep = d.matches.findIndex((m) => m.sha === current);
      if (quiet) matchAt = keep;
      else if (d.matches.length) {
        // A newer commit may only mention a pasted sha, as a revert does.
        const pasted = f.sha ? d.matches.findIndex((m) => m.sha.startsWith(f.sha.toLowerCase())) : -1;
        void goMatch(Math.max(0, stay && keep >= 0 ? keep : pasted));
      }
      else if (d.unreachable) {
        findNote = `${short(d.unreachable)} exists, but no branch or tag contains it, so it has no row here.`;
        select(d.unreachable);
      }
    } catch (e) {
      if (turn !== findTurn) return;
      matches = null;
      findFilter = NO_FILTER; // so that Enter tries again
      findNote = e instanceof Error ? e.message : String(e);
    } finally {
      if (turn === findTurn) finding = false;
    }
  }

  async function goMatch(i: number) {
    if (!matches?.length) return;
    const k = (i + matches.length) % matches.length;
    const f = findFilter;
    const m = matches[k];
    // A refresh meanwhile may have moved the match; a new search ends this one.
    if ((await showCommit(m.sha, m.index)) && f === findFilter && matches) {
      matchAt = matches.findIndex((x) => x.sha === m.sha);
    }
  }
  const stepMatch = (d: number) => void goMatch(matchAt < 0 ? 0 : matchAt + d);

  function setFilterMode(on: boolean) {
    if (on === filterMode) return;
    clearTimeout(searchTimer);
    cancelJump();
    clearFind();
    filterMode = on;
    patchTabView(viewKey, { graphFilter: on || undefined });
    const f = parseQuery(query);
    if (on) {
      if (!isEmpty(f)) applyFilter(f);
      return;
    }
    if (!isEmpty(applied)) {
      applied = NO_FILTER;
      seq++;
    }
    void runFind(f, false, true);
  }

  // ---- Going to a commit that may not be loaded. Lanes are computed from the
  // top, so everything above the commit has to be loaded first. The pages are
  // collected on the side and put in the list once: cancelling leaves the
  // graph untouched, and the rows are drawn one time, not once per page.
  // Measured on a 2017 laptop processor: 5,200 rows take 1.4 s to draw and
  // 0.1 s per arrow key, 10,000 take 2.6 s and 0.2 s, 15,200 take 4 s and 0.26 s.
  // Above this the list stays slow after the jump, so the reader decides.
  const ASK_ABOVE = 5000;
  const CHUNK = 2000;
  type Jump = { sha: string; rows: number; done: number; ask: boolean };
  let jump = $state<Jump | null>(null);
  let jumpTurn = 0;
  let jumpStop = new AbortController();
  let answerAsk: ((go: boolean) => void) | null = null;

  function cancelJump() {
    jumpTurn++;
    jumpStop.abort();
    jumpStop = new AbortController();
    answerAsk?.(false);
    answerAsk = null;
    jump = null;
  }
  $effect(() => cancelJump);

  const rowBySha = $derived(new Map(commits.map((c, i) => [c.sha, i])));
  const rowOf = (sha: string) => rowBySha.get(sha) ?? -1;

  async function showCommit(sha: string, index?: number, keepSelection = false): Promise<boolean> {
    cancelJump();
    const turn = jumpTurn;
    await listReady();
    if (turn !== jumpTurn) return false;
    if (rowOf(sha) < 0) {
      try {
        if (!(await loadDownTo(sha, index, turn))) return false;
      } catch (e) {
        if (turn === jumpTurn) {
          jump = null;
          showToast(e instanceof Error ? e.message : String(e));
        }
        return false;
      }
      await tick();
      if (turn !== jumpTurn) return false;
    }
    const i = rowOf(sha);
    if (i < 0) {
      showToast(`${short(sha)} is no longer in the history.`);
      return false;
    }
    if (!keepSelection) select(sha);
    centre(i);
    return true;
  }

  async function loadDownTo(sha: string, index: number | undefined, turn: number, agreed = false): Promise<boolean> {
    const { signal } = jumpStop;
    if (index === undefined) {
      const d = await askPositions({ ...NO_FILTER, sha }, signal);
      if (turn !== jumpTurn) return false;
      index = d.matches[0]?.index;
      if (index === undefined && d.hidden.length) {
        void offerBranches(d.hidden[0].sha);
        return false;
      }
      if (index === undefined) {
        showToast(d.unreachable ? `No branch or tag contains ${short(sha)}.` : `${short(sha)} was not found.`);
        if (d.unreachable) select(d.unreachable);
        return false;
      }
    }
    // Some rows past the commit, so that it can sit mid-view.
    const want = Math.ceil((index + 40) / PAGE) * PAGE;
    jump = { sha, rows: want, done: fetched, ask: want > ASK_ABOVE && !agreed };
    if (jump.ask) {
      const go = await new Promise<boolean>((resolve) => { answerAsk = resolve; });
      if (!go || turn !== jumpTurn) return false;
      jump = { ...jump, ask: false };
    }
    // A refresh may have started since; its rows are the ones to add to.
    await listReady();
    if (turn !== jumpTurn) return false;
    // Takes the list over: a page still on its way is dropped. A refresh that
    // starts meanwhile goes first, and this starts again on its rows.
    const token = ++loadToken;
    loading = true;
    try {
      const seen = new Set(commits.map((c) => c.sha));
      const added: Commit[] = [];
      let at = fetched;
      let more = true;
      while (more && at < want) {
        const qs = new URLSearchParams({ repo, skip: String(at), limit: String(Math.min(CHUNK, want - at)) });
        const res = await askLog(scopeParams(qs), signal);
        const d = await res.json();
        if (turn !== jumpTurn) return false;
        if (token !== loadToken) {
          await listReady();
          if (turn !== jumpTurn) return false;
          return await loadDownTo(sha, undefined, turn, true);
        }
        if (!res.ok) throw new Error(d.error ?? `HTTP ${res.status}`);
        for (const c of d.commits as Commit[]) {
          if (seen.has(c.sha)) continue;
          seen.add(c.sha);
          added.push(c);
        }
        at += d.commits.length;
        more = !!d.truncated;
        jump = { sha, rows: want, done: at, ask: false };
      }
      commits = [...commits, ...added];
      fetched = at;
      truncated = more;
      jump = null;
      return true;
    } finally {
      if (token === loadToken) loading = false;
    }
  }

  // Requests from outside the search: another panel's commit, or HEAD. A
  // filtered list that lacks the commit gives way to the full graph.
  async function goToCommit(sha: string, keepSelection = false) {
    await listReady();
    if (filterMode && rowOf(sha) < 0 && !isEmpty(applied)) {
      clearTimeout(searchTimer);
      query = '';
      applied = NO_FILTER;
      seq++;
    }
    await showCommit(sha, undefined, keepSelection);
  }
  $effect(() => {
    const sha = goTo;
    if (!sha || !repo) return;
    untrack(() => {
      // The remembered scroll offset must not land after this one.
      rowsPlaced = true;
      onGoTo?.();
      void goToCommit(sha);
    });
  });

  // After a commit, a fetch or Refresh the positions are stale.
  $effect(() => {
    seq;
    untrack(() => {
      if (matches || (filterMode && scoped && !isEmpty(applied))) void runFind(filterMode ? applied : findFilter, true);
      else if (filterMode) clearFind();
    });
  });

  // Where the matches sit along the scrolled height, one mark per half percent
  // at most so that a common word does not draw thousands of them.
  const marks = $derived.by(() => {
    const spots = new Set<number>();
    if (!matches?.length) return spots;
    commits.forEach((c, i) => {
      if (matchSet.has(c.sha)) spots.add(Math.round((i / commits.length) * 200) / 2);
    });
    return spots;
  });
  const currentMark = $derived.by(() => {
    const i = matches && matchAt >= 0 ? rowOf(matches[matchAt].sha) : -1;
    return i < 0 ? -1 : (i / commits.length) * 100;
  });
  const olderMatches = $derived.by(() => {
    if (!matches) return 0;
    return matches.filter((m) => !rowBySha.has(m.sha)).length;
  });

  // ---- The branch filter's list, and the ways to change it.
  const shortRef = (full: string) => full.replace(/^refs\/(heads|remotes)\//, '');
  const headTip = $derived(refs.tips.find((t) => t.kind === 'local' && t.name === refs.head));
  const tickedRefs = $derived(new Set(scope.refs));
  // The server keeps `origin/HEAD` out of `tips`: it only points to a branch.
  const pickable = $derived.by(() => {
    const rest = branches.filter((t) => t.full !== headTip?.full && t.full !== base?.full);
    const main = base && base.full !== headTip?.full && base.kind !== 'tag' ? [base] : [];
    const list = [...(headTip ? [headTip] : []), ...main, ...rest.filter((t) => t.kind === 'local'), ...rest.filter((t) => t.kind === 'remote')];
    return list.filter((t) => scope.remotes || t.kind === 'local');
  });
  const pickGroups = $derived.by((): PickGroup[] => {
    const item = (t: (typeof pickable)[number]) => ({
      id: t.full, name: t.name, ticked: tickedRefs.has(t.full),
      note: t.full === headTip?.full ? 'current' : t.full === base?.full ? 'main line' : '',
    });
    const first = pickable.filter((t) => t.full === headTip?.full || t.full === base?.full);
    const rest = pickable.filter((t) => !first.includes(t));
    return [
      { label: '', items: [{ id: '', name: 'Show all', ticked: !scoped }, ...first.map(item)] },
      { label: 'Local', items: rest.filter((t) => t.kind === 'local').map(item) },
      { label: 'Remote', items: rest.filter((t) => t.kind === 'remote').map(item) },
    ];
  });
  const hitsText = $derived.by(() => {
    if (!matches) return 'searching…';
    if (!matches.length && hiddenTotal) return hidden.length === 1 && hidden[0].branch ? `found in ${hidden[0].branch.name} (hidden)` : 'found in hidden branches only';
    const count = matches.length && matchAt >= 0 ? `${matchAt + 1} of ${matches.length}` : `${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`;
    return count + (scoped ? ' in shown branches' : '');
  });
  // The Filter mode's empty list is no answer before the hidden part is known.
  const hiddenOnly = $derived(filterMode && !commits.length && (hiddenTotal > 0 || (scoped && finding)));
  const shownCount = $derived.by(() => scope.refs.length || branches.filter((t) => t.kind === 'local').length);
  const scopeLabel = $derived(
    scope.refs.length ? shortRef(scope.refs[0]) + (scope.refs.length > 1 ? ` + ${scope.refs.length - 1}` : '') : scope.remotes ? 'Show all' : 'Local only',
  );
  const headHidden = $derived(!!scope.refs.length && !!headTip && !tickedRefs.has(headTip.full));
  const quietRef = (full: string) => {
    const name = full.replace('HEAD -> ', '');
    if (!scoped || !/^refs\/(heads|remotes)\//.test(name)) return false;
    return scope.refs.length ? !tickedRefs.has(name) : name.startsWith('refs/remotes/');
  };
  let pickOpen = $state(false);
  let pickBtn = $state<HTMLButtonElement | null>(null);
  const narrowHead = $derived.by(() => paneW > 0 && paneW < 900);

  // A commit that the shown branches do not hold, and the branches that do.
  type Offer = { sha: string; branches: { name: string; full: string }[] | null };
  let offer = $state.raw<Offer | null>(null);
  let offerAll = $state(false);
  async function offerBranches(sha: string) {
    hiddenOpen = false;
    offerAll = false;
    offer = { sha, branches: null };
    let found: Offer['branches'] = [];
    try {
      const res = await fetch(`/api/git/contains?${new URLSearchParams({ repo, sha })}`);
      if (res.ok) found = (await res.json()).branches;
    } catch { /* `Show all` still works */ }
    if (offer?.sha === sha) offer = { sha, branches: found };
  }

  // Keeps `sha` (the selected commit, unless told otherwise) selected and in view.
  async function changeScope(next: Scope, sha = selected) {
    cancelJump();
    offer = null;
    hiddenOpen = false;
    dropNote = '';
    saveScope(next);
    seq++;
    if (!sha) return;
    await listReady();
    if (rowOf(sha) < 0 && !isEmpty(applied) && !(await listMatch(sha, next))) return;
    await showCommit(sha, undefined, sha === selected);
  }
  // The Filter mode lists matches only, a page at a time: load down to this one,
  // or say that the shown branches do not hold it.
  async function listMatch(sha: string, asked: Scope): Promise<boolean> {
    try {
      if ((await askPositions(applied)).matches.some((m) => m.sha === sha)) {
        while (scope === asked && rowOf(sha) < 0 && truncated && !error) await load(repo, true);
        return scope === asked && rowOf(sha) >= 0;
      }
      const held = (await askPositions({ ...NO_FILTER, sha })).matches.length;
      if (scope === asked && !held) void offerBranches(sha);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
    return false;
  }
  function pickBranch(id: string) {
    if (!id) return void changeScope(ALL);
    const ticked = tickedRefs.has(id) ? scope.refs.filter((x) => x !== id) : [...scope.refs, id];
    void changeScope({ ...scope, refs: ticked });
  }
  function setRemotes(on: boolean) {
    void changeScope({ refs: on ? scope.refs : scope.refs.filter((x) => x.startsWith('refs/heads/')), remotes: on });
  }
  function pickCurrentAndBase() {
    const two = [headTip, base].filter((t) => !!t && t.kind !== 'tag').map((t) => t!.full);
    if (two.length) void changeScope({ refs: [...new Set(two)], remotes: scope.remotes || two.some((x) => x.startsWith('refs/remotes/')) });
  }
  function addBranch(full: string, sha = selected) {
    // From `Local only` the local branches stay, each by its name.
    const now = scope.refs.length ? scope.refs : branches.filter((t) => t.kind === 'local').map((t) => t.full);
    void changeScope({ refs: [...new Set([...now, full])], remotes: scope.remotes || full.startsWith('refs/remotes/') }, sha);
  }

  let searchEl = $state<HTMLInputElement | null>(null);
  function onSearchKey(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      // Enter applies what was just typed; once that is applied it steps.
      if (filterMode || !sameFilter(parseQuery(query), findFilter)) applyQuery(true);
      else if (jump?.ask) answerAsk?.(true);
      else if (!jump) stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (jump) cancelJump();
      else if (query) {
        query = '';
        applyQuery(true);
      } else {
        rowsEl?.focus();
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      rowsEl?.focus();
      if (!selected && commits.length) selectAt(0);
    }
  }

  // ---- The graph. `src/lib/git-graph.ts` decides columns, lines and colors;
  // this component only draws them. Color belongs to the line, not its column.
  const BASE_KEY = 'gmd-graph-base:';
  let pickedBase = $state('');
  $effect(() => { pickedBase = localStorage.getItem(BASE_KEY + repoId) ?? ''; });
  const base = $derived(refs.tips.find((t) => t.name === pickedBase) ?? refs.tips.find((t) => t.name === refs.base));
  const branches = $derived(refs.tips.filter((t) => t.kind !== 'tag'));
  function pickBase(name: string) {
    pickedBase = name;
    if (name === refs.base) localStorage.removeItem(BASE_KEY + repoId);
    else localStorage.setItem(BASE_KEY + repoId, name);
    // A filtered graph asks the server where the main line comes in.
    if (scoped) seq++;
  }
  // Under a filter the tip of main may not be listed, but its history can be.
  const shownBase = $derived.by(() => {
    if (!base || !scoped || mainEntry?.full !== base.full) return base;
    return mainEntry.sha ? { ...base, sha: mainEntry.sha } : undefined;
  });

  const layout = $derived(
    flat ? null : layoutGraph(commits, { base: shownBase, head: head ? { name: refs.head || 'HEAD', sha: head } : null, tips: refs.tips, complete: !truncated }),
  );
  const colorOf = (line: string) => LINE_COLORS[layout?.lines.get(line)?.color ?? MAIN_COLOR];
  // A flat list has no lines, so its dots must not borrow a line's color.
  const FLAT_COLOR = '#8a8a8a';
  const columnAt = (i: number) => layout?.rows[i]?.column ?? 0;
  const graphW = $derived(PAD_X * 2 + ((layout?.width || 1) - 1) * LANE_W);
  const paths = $derived(layout ? linePaths(layout) : []);
  const dots = $derived(
    layout
      ? dotPaths(layout.rows.map((r) => r.column), layout.rows.map((r) => layout.lines.get(r.line)?.color ?? MAIN_COLOR))
      : dotPaths(commits.map(() => 0), commits.map(() => -1)),
  );
  const headRow = $derived(rowOf(head));

  // ---- Direct parents and children of the selected commit.
  const selIndex = $derived(rowOf(selected));
  const relatives = $derived.by(() => {
    const found = selIndex < 0 ? [] : relativesOf(commits, rowBySha, selIndex);
    // In a path filter these are the nearest commits that touched the path.
    return applied.path ? found.map((r) => ({ ...r, tag: r.kind === 'parent' ? 'older' : 'newer', role: ', same path' })) : found;
  });
  const relativeBySha = $derived(new Map(relatives.filter((r) => r.row >= 0).map((r) => [r.sha, r])));
  const relativeEdges = $derived.by(() => {
    if (!layout || selIndex < 0) return [];
    const up = relatives.filter((r) => r.kind === 'child').flatMap((r) => edgesDown(layout, r.row).filter((e) => e.to === selIndex));
    return [...up, ...edgesDown(layout, selIndex)];
  });
  const MAX_CUES = 4;
  const above = $derived(relatives.filter((r) => r.row >= 0 && r.row < topRow));
  const below = $derived(relatives.filter((r) => r.row > bottomRow));
  const unloaded = $derived(relatives.filter((r) => r.row < 0));
  // Counted from the selected commit, or from the middle of the view once that
  // commit itself has been scrolled away.
  function cueText(r: Relative): string {
    const from = selIndex >= topRow && selIndex <= bottomRow ? selIndex : Math.round((topRow + bottomRow) / 2);
    const n = Math.abs(r.row - from);
    return `${r.tag}: ${n.toLocaleString('en')} row${n === 1 ? '' : 's'} ${r.row < from ? 'up' : 'down'}`;
  }
  function follow(sha: string) {
    void goToCommit(sha, true);
    rowsEl?.focus();
  }

  // ---- The strip above the rows names the lines that cross the view.
  const named = $derived.by(() => {
    if (!layout) return [];
    const inView = (line: string) => {
      for (let i = topRow; i <= Math.min(bottomRow, layout.rows.length - 1); i++) {
        const r = layout.rows[i];
        if (r.line === line || r.segments.some((s) => s.line === line || s.riders?.includes(line))) return true;
      }
      return false;
    };
    const current = layout.lines.get(CURRENT_LINE);
    const list = [];
    if (base && inView(MAIN_LINE)) list.push({ id: MAIN_LINE, name: base.name, note: headRow >= 0 && layout.rows[headRow].line === MAIN_LINE ? 'you are here' : '', color: LINE_COLORS[MAIN_COLOR] });
    if (current && inView(CURRENT_LINE)) list.push({ id: CURRENT_LINE, name: refs.head || 'HEAD', note: 'current branch', color: LINE_COLORS[CURRENT_COLOR] });
    return list;
  });

  function badge(r: string, full = r): { text: string; kind: string } {
    if (r.startsWith('HEAD -> ')) return { text: r.slice(8), kind: 'head' };
    if (r === 'HEAD') return { text: 'HEAD', kind: 'head' };
    if (r.startsWith('tag: ')) return { text: r.slice(5), kind: 'tag' };
    // By type, not by looking for a slash: `feature/a` is a local branch. Refs
    // that are neither (`refs/stash`) keep the quiet style.
    return { text: r, kind: full.startsWith('refs/heads/') ? 'local' : 'remote' };
  }

  // Two quick clicks can be answered in the other order; the last click wins.
  let detailTurn = 0;
  async function loadDetail(sha: string): Promise<boolean> {
    const turn = ++detailTurn;
    detail = null;
    detailError = '';
    try {
      const res = await fetch(`/api/git/commit?repo=${encodeURIComponent(repo)}&sha=${sha}`);
      const d = await res.json();
      if (turn !== detailTurn) return true;
      if (!res.ok) {
        detailError = d.error ?? `HTTP ${res.status}`;
        return false;
      }
      detail = d;
      return true;
    } catch (e) {
      if (turn !== detailTurn) return true;
      detailError = e instanceof Error ? e.message : String(e);
      return false;
    }
  }

  function select(sha: string) {
    cmp = null;
    selected = sha;
    patchTabView(viewKey, { sha });
    void loadDetail(sha);
  }

  function closeDetail() {
    cmp = null;
    selected = '';
    detail = null;
    detailError = '';
    patchTabView(viewKey, { sha: '' });
  }

  // ---- Keyboard. The list is ONE tab stop (rows are tabindex -1) so Tab
  // leaves the graph instead of walking four hundred buttons; the arrow keys
  // move the selection, and the details pane follows it like a list view.

  function reveal(i: number) {
    const el = rowsEl;
    if (!el) return;
    const top = i * ROW_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
  }

  function centre(i: number) {
    if (rowsEl) rowsEl.scrollTop = i * ROW_H + ROW_H / 2 - rowsEl.clientHeight / 2;
  }

  function selectAt(i: number) {
    const n = commits.length;
    if (!n) return;
    const k = Math.max(0, Math.min(n - 1, i));
    select(commits[k].sha);
    reveal(k);
    // Walking off the loaded end asks for the next page, as scrolling would.
    if (k >= n - 5) loadMore();
  }

  function jumpToHead() {
    const i = rowOf(head);
    if (i >= 0) selectAt(i);
    else if (head) void goToCommit(head);
    else showToast('No HEAD.');
  }

  function onListKey(e: KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const page = Math.max(1, Math.floor((rowsEl?.clientHeight ?? 240) / ROW_H) - 1);
    const at = selIndex;
    let handled = true;
    switch (e.key) {
      case 'ArrowDown': selectAt(at < 0 ? 0 : at + 1); break;
      case 'ArrowUp': selectAt(at < 0 ? 0 : at - 1); break;
      case 'PageDown': selectAt(at + page); break;
      case 'PageUp': selectAt(at - page); break;
      case 'Home': selectAt(0); break;
      case 'End': selectAt(commits.length - 1); break;
      case 'Enter':
        // Already showing this commit: Enter goes one level deeper, into the
        // first changed file, the way Enter on a tree row opens the file.
        if (at >= 0 && detail && detail.sha === selected && !cmp && detail.files[0]) openFileDiff(detail.files[0]);
        else if (at >= 0) select(selected);
        else selectAt(0);
        break;
      case 'Escape':
        if (menu) menu = null;
        else if (jump) cancelJump();
        else if (cmp) cmp = null;
        else if (selected) closeDetail();
        else handled = false;
        break;
      case '/': searchEl?.focus(); searchEl?.select(); break;
      case 'h': case 'H': jumpToHead(); break;
      case 'ContextMenu':
        if (at >= 0) openMenuAt(commits[at].sha, at);
        break;
      default:
        if (e.key === 'F10' && e.shiftKey && at >= 0) openMenuAt(commits[at].sha, at);
        else handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // Scrolling near the end of what is loaded fetches the next page.
  $effect(() => {
    const el = rowsEl;
    if (!el) return;
    const on = () => {
      readWindow();
      if (el.scrollTop + el.clientHeight > el.scrollHeight - ROW_H * 20) loadMore();
    };
    el.addEventListener('scroll', on, { passive: true });
    return () => el.removeEventListener('scroll', on);
  });

  // ---- Commit actions: the row's context menu, the same actions on the
  // details header, and a two-step compare (mark one commit as the base, then
  // compare any other against it). The result is drawn in the details pane by
  // the same `/api/git/compare?mode=direct` call the Tree Compare sidebar uses.
  let menu = $state<{ sha: string; x: number; y: number; kb?: boolean } | null>(null);
  let marked = $state('');
  type Cmp = { base: string; head: string; files: FileChange[]; error: string; loading: boolean };
  let cmp = $state<Cmp | null>(null);

  function openMenu(e: MouseEvent, sha: string) {
    e.preventDefault();
    menu = { sha, x: e.clientX, y: e.clientY };
  }
  function openMenuAt(sha: string, i: number) {
    const box = rowsEl?.getBoundingClientRect();
    if (!box || !rowsEl) return;
    menu = { sha, x: box.left + 40, y: box.top + (i + 1) * ROW_H - rowsEl.scrollTop, kb: true };
  }
  // A menu opened from the keyboard takes focus, so the arrow keys walk its
  // items and Enter runs one; without this Shift+F10 opens a menu only the
  // mouse can use.
  $effect(() => {
    if (menu?.kb && menuEl) menuEl.querySelector<HTMLElement>('.mitem')?.focus();
  });
  function onMenuKey(e: KeyboardEvent) {
    const items = [...(menuEl?.querySelectorAll<HTMLElement>('.mitem') ?? [])];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Tab') next = at;
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  }
  $effect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      if (e.target instanceof Node && menuEl?.contains(e.target) && e.type !== 'keydown') return;
      // Escape closes the menu and nothing else; the list's own Escape would
      // otherwise close the details pane underneath on the same keypress.
      if (e instanceof KeyboardEvent) {
        e.stopPropagation();
        // Focus was inside the menu, which is about to go: hand it back to
        // the list so the arrow keys keep working.
        if (menuEl?.contains(document.activeElement)) rowsEl?.focus();
      }
      menu = null;
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('keydown', close, true);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('keydown', close, true);
      window.removeEventListener('blur', close);
    };
  });
  let menuEl = $state<HTMLElement | null>(null);

  function act(fn: () => void) {
    menu = null;
    fn();
    rowsEl?.focus();
  }

  async function copySha(sha: string) {
    await toClipboard(sha);
    showToast(`Copied ${short(sha)}.`);
  }

  function markForCompare(sha: string) {
    marked = marked === sha ? '' : sha;
    if (marked) showToast(`Selected ${short(sha)} for compare.`);
  }

  async function compare(base: string, to: string) {
    if (!base || !to || base === to) return;
    selected = to;
    patchTabView(viewKey, { sha: to });
    cmp = { base, head: to, files: [], error: '', loading: true };
    try {
      const qs = new URLSearchParams({ repo, base, head: to, mode: 'direct' });
      const res = await fetch(`/api/git/compare?${qs}`);
      const d = await res.json();
      if (!cmp || cmp.base !== base || cmp.head !== to) return;
      if (!res.ok) cmp = { ...cmp, loading: false, error: d.error ?? `HTTP ${res.status}` };
      else cmp = { ...cmp, loading: false, files: d.files ?? [] };
    } catch (e) {
      if (cmp && cmp.base === base && cmp.head === to) cmp = { ...cmp, loading: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  const subjectOf = (sha: string) => commits.find((c) => c.sha === sha)?.subject ?? '';

  // What this commit did to this file: its own state against its first parent,
  // which is the diff the row in the list is describing. In compare mode the
  // two sides are the compared commits instead.
  function openFileDiff(f: FileChange) {
    if (cmp) {
      onOpenDiff(repo, { path: f.path, staged: false, base: cmp.base, baseLabel: short(cmp.base), to: cmp.head, toLabel: short(cmp.head) });
      return;
    }
    if (!detail) return;
    const parent = detail.parents[0];
    onOpenDiff(repo, {
      path: f.path,
      staged: false,
      base: parent ?? EMPTY_TREE,
      baseLabel: parent ? short(parent) : 'empty',
      to: detail.sha,
      toLabel: short(detail.sha),
    });
  }

  const baseOf = (p: string) => p.split('/').pop() ?? p;

  interface FileNode { name: string; dir: string; files: FileChange[]; kids: FileNode[] }

  // The commit's changed files as a folder tree rather than a column of full
  // paths: in a repo of any depth the interesting part of a path is its tail,
  // and a flat list buries it behind the same prefix on every row.
  function buildTree(files: FileChange[]): FileNode {
    const root: FileNode = { name: '', dir: '', files: [], kids: [] };
    for (const f of files) {
      const segs = f.path.split('/');
      let node = root;
      for (let i = 0; i < segs.length - 1; i++) {
        const dir = segs.slice(0, i + 1).join('/');
        let kid = node.kids.find((k) => k.dir === dir);
        if (!kid) {
          kid = { name: segs[i], dir, files: [], kids: [] };
          node.kids.push(kid);
        }
        node = kid;
      }
      node.files.push(f);
    }
    squash(root);
    sortNode(root);
    return root;
  }

  // A folder whose only child is another folder is drawn as "src / lib": one
  // row instead of a staircase of single entries, the way the explorer does
  // it. The root is left alone — its children are the top level.
  function squash(n: FileNode) {
    while (n.dir && !n.files.length && n.kids.length === 1) {
      const only = n.kids[0];
      n.name = `${n.name} / ${only.name}`;
      n.dir = only.dir;
      n.files = only.files;
      n.kids = only.kids;
    }
    for (const k of n.kids) squash(k);
  }

  // Folders above files, each side alphabetical: the order every file tree
  // uses, and the one that makes two commits comparable at a glance.
  function sortNode(n: FileNode) {
    n.kids.sort((a, b) => a.name.localeCompare(b.name));
    n.files.sort((a, b) => baseOf(a.path).localeCompare(baseOf(b.path)));
    for (const k of n.kids) sortNode(k);
  }

  // Keyed by folder path and deliberately not reset between commits: walking a
  // series of commits through the same subtree keeps the shape you set up.
  // Remembered as the list of folded paths rather than the whole map, because
  // open is the default and a folder nobody touched has nothing to record.
  let folded = $state<Record<string, boolean>>(
    Object.fromEntries((remembered?.folds ?? []).map((d) => [d, true])),
  );
  function toggleFold(dir: string) {
    folded[dir] = !folded[dir];
    patchTabView(viewKey, { folds: Object.keys(folded).filter((k) => folded[k]) });
  }
  const tree = $derived(cmp ? buildTree(cmp.files) : detail ? buildTree(detail.files) : null);

  let toast = $state('');
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  function showToast(msg: string) {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast = ''; }, 2000);
  }
  $effect(() => () => clearTimeout(toastTimer));

  async function copyPath(p: string) {
    await toClipboard(p);
    showToast('Copied path.');
  }

  // The file as it stood at this commit, not as it stands now — the read-only
  // twin of the ↗ button beside it.
  function openAtCommit(f: FileChange) {
    if (cmp) {
      onOpenAtRef(repo, f.path, cmp.head, short(cmp.head));
      return;
    }
    if (!detail) return;
    onOpenAtRef(repo, f.path, detail.sha, short(detail.sha));
  }

  // Neither scroller has a document behind it to anchor against, so both keep
  // pixels: `px` for the commit list, `aux` for the details beside it. The
  // write is debounced because a scroll fires per frame and this one ends up
  // in localStorage.
  let rowsEl = $state<HTMLElement | null>(null);
  // ---- Room. Measured on the pane, not the window: sidebars and split views
  // change it. The lanes give way first and scroll sideways on their own, so a
  // subject never leaves its dot's row and never gets under SUBJECT_MIN.
  const SUBJECT_MIN = 160;
  const TEXT_MIN = SUBJECT_MIN + 102; // a shortened badge or tag, gaps, padding
  const LIST_MIN = 340;
  const DETAIL_W = 340;
  let rowsW = $state(0);
  let rowsH = $state(0);
  let paneW = $state(0);
  let paneH = $state(0);
  type Widths = { lanes?: number; detail?: number; detailH?: number };
  const WIDTHS_KEY = 'gmd-graph-widths';
  let widths = $state.raw<Widths>(readWidths());
  function readWidths(): Widths {
    try {
      return JSON.parse(localStorage.getItem(WIDTHS_KEY) ?? '{}') ?? {};
    } catch {
      return {};
    }
  }
  function saveWidths(w: Widths) {
    widths = w;
    localStorage.setItem(WIDTHS_KEY, JSON.stringify(w));
  }
  const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
  const stacked = $derived(paneW > 0 && paneW < 600);
  const lanesW = $derived(
    rowsW ? Math.round(Math.min(graphW, clamp(widths.lanes ?? rowsW * 0.4, PAD_X * 2, Math.max(PAD_X * 2, rowsW - TEXT_MIN)))) : graphW,
  );
  const tight = $derived(paneW > 0 && (paneW < 900 || rowsW - lanesW < 480));
  const tiny = $derived(stacked || (rowsW > 0 && rowsW - lanesW < 340));
  // Past this many, badges shrink to one letter each; the rest fold into "+N".
  const maxBadges = $derived(tiny ? 1 : tight ? 2 : 5);
  const detailW = $derived(clamp(widths.detail ?? DETAIL_W, 160, Math.max(160, paneW - LIST_MIN)));
  const detailH = $derived(clamp(widths.detailH ?? paneH * 0.45, 60, Math.max(60, paneH - 140)));

  function drag(e: PointerEvent, axis: 'x' | 'y', start: number, sign: 1 | -1, key: keyof Widths) {
    e.preventDefault();
    const grip = e.currentTarget as HTMLElement;
    const from = axis === 'x' ? e.clientX : e.clientY;
    grip.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      saveWidths({ ...widths, [key]: Math.round(start + sign * ((axis === 'x' ? m.clientX : m.clientY) - from)) });
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('lostpointercapture', () => grip.removeEventListener('pointermove', move), { once: true });
  }

  // The thin scrollbar under the lanes owns the sideways offset.
  let barEl = $state<HTMLElement | null>(null);
  let shift = $state(0);
  const lanesCut = $derived(graphW > lanesW);
  $effect(() => { if (!barEl) shift = 0; });
  $effect(() => {
    const el = rowsEl;
    const bar = barEl;
    if (!el || !bar) return;
    const on = (e: WheelEvent) => {
      const by = e.shiftKey ? e.deltaX || e.deltaY : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
      if (!by) return;
      e.preventDefault();
      bar.scrollLeft += by;
    };
    el.addEventListener('wheel', on, { passive: false });
    return () => el.removeEventListener('wheel', on);
  });
  // A newly selected commit brings its dot into view, sideways too.
  $effect(() => {
    const bar = barEl;
    if (!bar || !selected || selIndex < 0) return;
    const x = laneX(columnAt(selIndex));
    const room = lanesW;
    if (x - PAD_X < bar.scrollLeft) bar.scrollLeft = x - PAD_X;
    else if (x + PAD_X > bar.scrollLeft + room) bar.scrollLeft = x + PAD_X - room;
  });

  // The rows on screen. Everything drawn per visible row hangs off these two,
  // so scrolling costs the same however many rows are loaded.
  let topRow = $state(0);
  let bottomRow = $state(0);
  function readWindow() {
    if (!rowsEl) return;
    topRow = Math.floor((rowsEl.scrollTop + ROW_H / 2) / ROW_H);
    bottomRow = Math.max(topRow, Math.floor((rowsEl.scrollTop + rowsEl.clientHeight - ROW_H / 2) / ROW_H));
  }
  $effect(() => {
    rowsH;
    // The details opening under the list must not cover the row just clicked.
    untrack(() => {
      const wasShown = selIndex >= topRow && selIndex <= bottomRow;
      if (wasShown) reveal(selIndex);
      readWindow();
    });
  });
  const hiddenDots = $derived.by(() => {
    if (!lanesCut || !layout) return [];
    const out: { row: number; left: boolean; color: string }[] = [];
    for (let i = Math.max(0, topRow - 10); i < Math.min(commits.length, bottomRow + 10); i++) {
      const x = laneX(columnAt(i)) - shift;
      if (x < 3 || x > lanesW - 3) out.push({ row: i, left: x < 3, color: colorOf(layout.rows[i].line) });
    }
    return out;
  });
  // The cue bar and the details open below the list: keep the commit just selected above them.
  $effect(() => {
    if (!selected) return;
    tick().then(() => {
      if (!rowsEl || selIndex < 0) return;
      const under = (selIndex + 1) * ROW_H - rowsEl.scrollTop - rowsEl.clientHeight;
      if (under > 0) rowsEl.scrollTop += under;
    });
  });
  let detailEl = $state<HTMLElement | null>(null);

  function trackScroll(el: HTMLElement | null, field: 'px' | 'aux') {
    if (!el || !viewKey) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => {
      clearTimeout(t);
      t = setTimeout(() => patchTabView(viewKey, { [field]: el.scrollTop }), 150);
    };
    el.addEventListener('scroll', on, { passive: true });
    return () => {
      clearTimeout(t);
      el.removeEventListener('scroll', on);
    };
  }
  $effect(() => trackScroll(rowsEl, 'px'));
  $effect(() => trackScroll(detailEl, 'aux'));

  // Placed only once, and only against content that exists: an offset means
  // nothing over an empty list, and the list arrives a fetch after the element
  // does. The guards are also what stops a freshly clicked commit inheriting
  // the scroll position of the one that was open before the reload.
  let rowsPlaced = false;
  $effect(() => {
    const el = rowsEl;
    const n = commits.length;
    if (!el || !n || rowsPlaced) return;
    rowsPlaced = true;
    const want = remembered?.px ?? 0;
    if (want > 0) requestAnimationFrame(() => { el.scrollTop = want; });
  });

  let detailPlaced = false;
  $effect(() => {
    const el = detailEl;
    if (!el || !detail || detailPlaced) return;
    detailPlaced = true;
    const want = remembered?.aux ?? 0;
    if (want > 0) requestAnimationFrame(() => { el.scrollTop = want; });
  });

  const STATUS: Record<string, string> = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'typechange' };
</script>

<!-- Recursive: a folder renders its own children through the same snippet. -->
{#snippet fileTree(node: FileNode, depth: number)}
  {#each node.kids as k (k.dir)}
    <li>
      <button
        type="button"
        class="frow"
        style="padding-left: {depth * 12}px"
        title={k.dir}
        onclick={() => toggleFold(k.dir)}
      >
        <span class="chev" class:open={!folded[k.dir]}>▸</span>
        <img class="ficon" alt="" aria-hidden="true" src={folderIconUrl(baseOf(k.dir), !folded[k.dir])} />
        <span class="fname dir">{k.name}</span>
      </button>
    </li>
    {#if !folded[k.dir]}{@render fileTree(k, depth + 1)}{/if}
  {/each}
  {#each node.files as f (f.path)}
    <li>
      <button
        type="button"
        class="frow"
        style="padding-left: {depth * 12}px"
        title="{f.path} — click to show this commit's diff"
        onclick={() => openFileDiff(f)}
      >
        <span class="st {f.status}" title={STATUS[f.status] ?? f.status}>{f.status}</span>
        <img class="ficon" alt="" aria-hidden="true" src={fileIconUrl(baseOf(f.path))} />
        <span class="fname">{baseOf(f.path)}</span>
      </button>
      <span class="factions">
        <button type="button" class="fact" title="Copy path" aria-label="Copy path" onclick={() => copyPath(f.path)}><i class="codicon codicon-copy" aria-hidden="true"></i></button>
        <button type="button" class="fact" title="Open this file as it was at this commit" aria-label="Open at this commit" onclick={() => openAtCommit(f)}><i class="codicon codicon-history" aria-hidden="true"></i></button>
        {#if f.status !== 'D'}
          <button type="button" class="fact" title="Open the current file" aria-label="Open current file" onclick={() => onOpenFile(repo, f.path)}><i class="codicon codicon-link-external" aria-hidden="true"></i></button>
        {/if}
      </span>
    </li>
  {/each}
{/snippet}

<div class="graph" class:finding={!!matches?.length}>
  <header class="ghead">
    <!-- "workspace" is not a repository, and a commit count is a claim about
         one that was actually queried. With nothing anchored, neither holds. -->
    <span class="repo">{repo || 'no repository'}</span>
    {#if repo && !hiddenOnly}<span class="count">{commits.length}{truncated ? '+' : ''} {countNoun}</span>{/if}
    {#if loading}<span class="count">loading…</span>{/if}
    {#if repo && branches.length}
      {#snippet remoteBox()}
        <label class="remotes"><input type="checkbox" checked={scope.remotes} onchange={(e) => setRemotes(e.currentTarget.checked)} /> Show remote branches</label>
      {/snippet}
      <span class="branchpick">
        <button
          type="button"
          class="btn"
          class:on={scoped}
          bind:this={pickBtn}
          aria-haspopup="listbox"
          aria-expanded={pickOpen}
          title={`Choose the branches to show.${scope.refs.length ? `\nShown: ${scope.refs.map(shortRef).join(', ')}` : ''}\nA branch includes all the history below it and every branch merged into it, as in: git log --graph --topo-order main`}
          onclick={() => { pickOpen = !pickOpen; }}
        >Branches: <b>{scopeLabel}</b> <i class="codicon codicon-chevron-down" aria-hidden="true"></i></button>
        {#if pickOpen}
          <div class="drop">
            <PickList opener={pickBtn} groups={pickGroups} label="Branches" placeholder="Filter branches…" onpick={pickBranch} onclose={(refocus) => { pickOpen = false; if (refocus) pickBtn?.focus(); }}>
              {#snippet top()}
                <div class="shortcuts">
                  <button type="button" class="btn" onclick={pickCurrentAndBase}>Current + base</button>
                  <button type="button" class="btn" onclick={() => void changeScope({ refs: [], remotes: false })}>Local only</button>
                </div>
              {/snippet}
              {#snippet bottom()}{#if narrowHead}{@render remoteBox()}{/if}{/snippet}
            </PickList>
          </div>
        {/if}
      </span>
      {#if !narrowHead}{@render remoteBox()}{/if}
      {#if scoped}
        <span class="count">Showing {shownCount} of {branches.length} branches</span>
        <button type="button" class="btn" onclick={() => void changeScope(ALL)}>Show all</button>
      {/if}
    {/if}
    <span class="search">
      <i class="codicon codicon-search" aria-hidden="true"></i>
      <input
        bind:this={searchEl}
        bind:value={query}
        type="text"
        spellcheck="false"
        disabled={!repo}
        placeholder="Search: text or sha, message:, author:, path:"
        title={'Plain text matches the message or a sha prefix. Prefixes: message:  author:  path:  (quote values with spaces). Enter and Shift+Enter step through the matches. Press / in the list to focus, Esc to clear.'}
        aria-label="Search commits"
        oninput={() => applyQuery()}
        onkeydown={onSearchKey}
      />
      {#if query}
        <button type="button" class="sclear" title="Clear search (Esc)" aria-label="Clear search" onclick={() => { query = ''; applyQuery(true); searchEl?.focus(); }}><i class="codicon codicon-close" aria-hidden="true"></i></button>
      {/if}
    </span>
    {#if !filterMode && (finding || matches)}
      <span class="hits" role="status">{hitsText}</span>
      <span class="seg">
        <button type="button" class="btn" disabled={!matches?.length} title="Previous match (Shift+Enter)" aria-label="Previous match" onclick={() => stepMatch(-1)}><i class="codicon codicon-arrow-up" aria-hidden="true"></i></button>
        <button type="button" class="btn" disabled={!matches?.length} title="Next match (Enter)" aria-label="Next match" onclick={() => stepMatch(1)}><i class="codicon codicon-arrow-down" aria-hidden="true"></i></button>
      </span>
    {/if}
    {#if hiddenTotal}
      <button type="button" class="btn hiddenhits" aria-expanded={hiddenOpen} title="List the matches in branches that are not shown" onclick={() => { hiddenOpen = !hiddenOpen; if (hiddenOpen) offer = null; }}>{hiddenTotal}{(filterMode ? commits : matches)?.length ? ' more' : ''} in hidden branches</button>
    {/if}
    <span class="seg" role="group" aria-label="Search mode">
      <button type="button" class="btn" disabled={!repo} aria-pressed={!filterMode} title="Keep the whole graph and highlight the matches" onclick={() => setFilterMode(false)}>Highlight</button>
      <button type="button" class="btn" disabled={!repo} aria-pressed={filterMode} title="List only the matches" onclick={() => setFilterMode(true)}>Filter</button>
    </span>
    {#if marked}
      <button type="button" class="markpill" title="Commit selected for compare: click to clear" onclick={() => { marked = ''; }}>
        base {short(marked)} <i class="codicon codicon-close" aria-hidden="true"></i>
      </button>
    {/if}
    <button type="button" class="btn" disabled={!repo} title="Jump to HEAD (h)" onclick={jumpToHead}>HEAD</button>
    <button type="button" class="btn" disabled={!repo} onclick={() => { seq++; }}>Refresh</button>
  </header>

  {#if error}
    <div class="note err">{error}</div>
  {:else if !commits.length && !loading}
    <div class="note">{hiddenOnly ? (hiddenTotal ? 'Found in hidden branches only.' : 'Searching…') : isFiltered ? 'No commits match this search.' : 'No commits yet.'}</div>
  {/if}

  {#if findNote}<div class="note" role="status">{findNote}</div>{/if}
  {#if dropNote}
    <div class="jump" role="status"><span>{dropNote}</span><button type="button" class="btn" onclick={() => { dropNote = ''; }}>OK</button></div>
  {/if}
  {#if headHidden && headTip}
    <div class="offer">
      <span>You are on <b>{headTip.name}</b> (hidden)</span>
      <button type="button" class="btn" onclick={() => addBranch(headTip.full)}>Add it</button>
    </div>
  {/if}
  {#if hiddenOpen && hidden.length}
    <div class="offer">
      <span>Matches in branches that are not shown</span>
      <button type="button" class="btn" onclick={() => void changeScope(ALL)}>Show all</button>
    </div>
    <ul class="hiddenlist" aria-label="Matches in hidden branches">
      {#each hidden as h (h.sha)}
        <li>
          <button type="button" class="hit" title="Open its details and list the branches that contain it" onclick={() => { select(h.sha); void offerBranches(h.sha); }}><code>{short(h.sha)}</code><span>{h.subject}</span><small>{h.date}</small></button>
          {#if h.branch}
            {@const b = h.branch}
            {#if h.others}<button type="button" class="btn" title="List every branch that contains this commit" onclick={() => void offerBranches(h.sha)}>Others…</button>{/if}
            <button type="button" class="btn add" title={`Show ${b.name} too, and go to this commit`} onclick={() => addBranch(b.full, h.sha)}>Add {b.name}</button>
          {:else}
            <small>in no branch</small>
          {/if}
        </li>
      {/each}
      {#if hiddenTotal > hidden.length}<li class="note">The first {hidden.length} of {hiddenTotal}. Show all branches to step through the rest.</li>{/if}
    </ul>
  {/if}
  {#if offer}
    {@const o = offer}
    <div class="offer" role="status">
      <span><code>{short(o.sha)}</code> is not in the shown branches.{o.branches && !o.branches.length ? ' No branch contains it, only a tag, a stash or HEAD.' : ''}</span>
      {#each (offerAll ? o.branches : o.branches?.slice(0, 5)) ?? [] as b (b.full)}
        <button type="button" class="btn" title="Show this branch too, and go to the commit" onclick={() => addBranch(b.full, o.sha)}>Add {b.name}</button>
      {/each}
      {#if o.branches && o.branches.length > 5 && !offerAll}<button type="button" class="btn" onclick={() => { offerAll = true; }}>{o.branches.length - 5} more contain it…</button>{/if}
      <button type="button" class="btn" onclick={() => void changeScope(ALL, o.sha)}>Show all</button>
      <button type="button" class="sclear" title="Dismiss" aria-label="Dismiss" onclick={() => { offer = null; }}><i class="codicon codicon-close" aria-hidden="true"></i></button>
    </div>
  {/if}
  {#if jump}
    <div class="jump" role="status">
      {#if jump.ask}
        <span>{short(jump.sha)} is far down: reaching it loads {jump.rows.toLocaleString('en')} rows, which can make the graph slow.</span>
        <button type="button" class="btn" onclick={() => answerAsk?.(true)}>Load them</button>
      {:else}
        <span>Loading to match… {jump.done.toLocaleString('en')} of {jump.rows.toLocaleString('en')} rows</span>
      {/if}
      <button type="button" class="btn" onclick={cancelJump}>Cancel</button>
    </div>
  {/if}

  <div class="body" class:stacked bind:clientWidth={paneW} bind:clientHeight={paneH}>
    <div class="list">
    {#if layout && commits.length}
      <div class="strip">
        {#each named as l (l.id)}
          <span class="lname" title={l.note ? `${l.name} (${l.note})` : l.name}>
            <i style="height: {lineWidth(l.id)}px; background: {l.color}"></i>
            <b>{l.name}</b>{#if l.note}<small>{l.note}</small>{/if}
          </span>
        {/each}
        {#if branches.length}
          <select class="basepick" title="Which branch is drawn as the main line" aria-label="Main line" value={base?.name ?? ''} onchange={(e) => pickBase(e.currentTarget.value)}>
            {#if !base}<option value="">Main line…</option>{/if}
            {#each branches as b (b.name)}<option value={b.name}>{b.name}</option>{/each}
          </select>
        {/if}
      </div>
    {/if}
    <div class="view">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="rows"
      class:tight
      class:tiny
      class:barred={lanesCut}
      style="--lanes: {lanesW}px"
      bind:this={rowsEl}
      bind:clientWidth={rowsW}
      bind:clientHeight={rowsH}
      tabindex="0"
      role="listbox"
      aria-label="Commits"
      aria-activedescendant={selected ? `gc-${selected}` : undefined}
      onkeydown={onListKey}
    >
      <div class="lanebox" style="height: {commits.length * ROW_H}px" aria-hidden="true">
        <svg class="lanes" width={graphW} height={commits.length * ROW_H} style="left: {-shift}px">
          {#each paths as p (p.line)}
            <path d={p.d} data-line={p.line} stroke={colorOf(p.line)} fill="none" stroke-width={lineWidth(p.line)} />
          {/each}
          {#each relativeEdges as e, k (k)}
            <path class="edge" d={e.d} stroke={colorOf(e.line)} fill="none" stroke-width={lineWidth(e.line) + 3} />
          {/each}
          {#each dots as d (d.color)}
            <path class="dots" d={d.d} stroke={LINE_COLORS[d.color] ?? FLAT_COLOR} stroke-width="8" stroke-linecap="round" />
          {/each}
          {#if headRow >= 0}<circle class="ring headring" cx={laneX(columnAt(headRow))} cy={rowY(headRow)} r="5" />{/if}
          {#each relativeBySha.values() as r (r.sha)}
            <circle class="ring {r.kind}" cx={laneX(columnAt(r.row))} cy={rowY(r.row)} r="6.5" />
          {/each}
          {#if selIndex >= 0}<circle class="ring self" cx={laneX(columnAt(selIndex))} cy={rowY(selIndex)} r="6.5" />{/if}
        </svg>
        {#each hiddenDots as h (h.row)}
          <i class="away codicon codicon-chevron-{h.left ? 'left' : 'right'}" class:left={h.left} style="top: {h.row * ROW_H}px; color: {h.color}"></i>
        {/each}
      </div>

      {#each commits as c (c.sha)}
        {@const rel = relativeBySha.get(c.sha)}
        <button
          type="button"
          class="row"
          id="gc-{c.sha}"
          role="option"
          aria-selected={selected === c.sha}
          tabindex="-1"
          class:sel={selected === c.sha}
          class:marked={marked === c.sha}
          class:match={matchSet.has(c.sha)}
          title={`${c.subject}\n${c.author}, ${c.date}${c.refs.length ? `\n${c.refs.join(', ')}` : ''}`}
          onclick={() => {
            if (selected === c.sha && !cmp) closeDetail();
            else select(c.sha);
            rowsEl?.focus();
          }}
          oncontextmenu={(e) => { select(c.sha); openMenu(e, c.sha); }}
        >
          {#if rel}<span class="rel {rel.kind}" title={rel.tag + rel.role}>{rel.tag}<span class="role">{rel.role}</span></span>{/if}
          {#if marked === c.sha}<span class="badge base" title="Selected for compare">base</span>{/if}
          {#each c.refs.slice(0, maxBadges) as ref, k (c.fullRefs?.[k] ?? ref)}
            {@const b = badge(ref, c.fullRefs?.[k])}
            {@const quiet = quietRef(c.fullRefs?.[k] ?? '')}
            <span class="badge {b.kind}" class:quiet title={quiet ? `${b.text} (not ticked in the branch filter)` : b.text}>{b.text}</span>
          {/each}
          {#if c.refs.length > maxBadges}
            <span class="badge local more-refs" title={c.refs.slice(maxBadges).join('\n')}>+{c.refs.length - maxBadges}</span>
          {/if}
          <span class="subject">{c.subject}</span>
          <span class="author">{c.author}</span>
          <span class="sha">{short(c.sha)}</span>
          <span class="date">{c.date}</span>
        </button>
      {/each}

      {#if truncated}
        <button type="button" class="more" tabindex="-1" disabled={loading} onclick={loadMore}>
          {loading ? 'Loading…' : `Load ${PAGE} more (${commits.length} loaded)`}
        </button>
      {:else if commits.length > PAGE}
        <div class="note">End of history: {commits.length} {countNoun}.</div>
      {/if}
    </div>
    {#if lanesCut}
      <div class="lanebar" style="width: {lanesW}px" bind:this={barEl} onscroll={() => { shift = barEl?.scrollLeft ?? 0; }}>
        <div style="width: {graphW}px"></div>
      </div>
    {/if}
    <div
      class="grip lanegrip"
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize the lanes, double-click to reset"
      style="left: {lanesW - 3}px"
      onpointerdown={(e) => drag(e, 'x', lanesW, 1, 'lanes')}
      ondblclick={() => saveWidths({ ...widths, lanes: undefined })}
    ></div>
    {#if matches?.length}
      <div class="marks" aria-hidden="true">
        {#each marks as at (at)}<i style="top: {at}%"></i>{/each}
        {#if currentMark >= 0}<i class="now" style="top: {currentMark}%"></i>{/if}
        {#if olderMatches}<b title="{olderMatches} older, not loaded yet">▾</b>{/if}
      </div>
    {/if}

    </div>
    {#snippet cues(list: Relative[])}
      {#each list.slice(0, MAX_CUES) as r (r.sha)}
        <button type="button" class="cue" title="Show {r.tag}{r.role} {short(r.sha)}; the selection stays" onclick={() => follow(r.sha)}>{cueText(r)}</button>
      {/each}
      {#if list.length > MAX_CUES}<span class="cue">and {list.length - MAX_CUES} more</span>{/if}
    {/snippet}
    {#if selIndex >= 0}
      <div class="cues">
        {@render cues(above)}
        {@render cues(below)}
        {#each unloaded.slice(0, MAX_CUES) as r (r.sha)}
          {#if truncated && !isFiltered}
            <button type="button" class="cue" title="Load the rows down to {short(r.sha)}; the selection stays" onclick={() => follow(r.sha)}>{r.tag} {short(r.sha)} not loaded yet</button>
          {:else}
            <span class="cue">{r.tag} {short(r.sha)} {isFiltered ? 'not in this filtered list' : 'not in this clone'}</span>
          {/if}
        {/each}
        {#if isFiltered}<span class="cue">children outside the filter are not shown</span>{/if}
      </div>
    {/if}
    </div>

    {#if selected}
      <div
        class="grip detailgrip"
        role="separator"
        aria-orientation={stacked ? 'horizontal' : 'vertical'}
        title="Drag to resize the details, double-click to reset"
        onpointerdown={(e) => (stacked ? drag(e, 'y', detailH, -1, 'detailH') : drag(e, 'x', detailW, -1, 'detail'))}
        ondblclick={() => saveWidths({ ...widths, [stacked ? 'detailH' : 'detail']: undefined })}
      ></div>
      <aside class="detail" style={stacked ? `height: ${detailH}px` : `width: ${detailW}px`} bind:this={detailEl}>
        {#if cmp}
          <div class="dhead">
            <span class="dsubject">Compare {short(cmp.base)} .. {short(cmp.head)}</span>
            <button type="button" class="btn close" title="Swap sides" onclick={() => cmp && compare(cmp.head, cmp.base)}><i class="codicon codicon-arrow-swap" aria-hidden="true"></i></button>
            <button type="button" class="btn close" title="Back to commit details (Esc)" onclick={() => { cmp = null; }}><i class="codicon codicon-close" aria-hidden="true"></i></button>
          </div>
          <div class="meta"><span class="mono">{short(cmp.base)}</span> {subjectOf(cmp.base)}</div>
          <div class="meta"><span class="mono">{short(cmp.head)}</span> {subjectOf(cmp.head)}</div>
          {#if cmp.error}
            <div class="note err">{cmp.error}</div>
          {:else if cmp.loading}
            <div class="note">Loading…</div>
          {:else}
            <div class="fhead">{cmp.files.length} file{cmp.files.length === 1 ? '' : 's'} differ</div>
            <ul class="files">
              {#if tree}{@render fileTree(tree, 0)}{/if}
            </ul>
          {/if}
        {:else if detailError}
          <div class="note err">{detailError}</div>
        {:else if !detail}
          <div class="note">Loading…</div>
        {:else}
          <div class="dhead">
            <span class="dsubject">{detail.subject}</span>
            <button type="button" class="btn close" title="Close details" onclick={closeDetail}><i class="codicon codicon-close" aria-hidden="true"></i></button>
          </div>
          <div class="meta">{detail.author} &lt;{detail.email}&gt;</div>
          <div class="meta">{detail.date}</div>
          <div class="meta mono">{detail.sha}</div>
          <div class="cacts">
            {@render actions(detail.sha)}
          </div>
          {#if detail.body}<pre class="bodytext">{detail.body}</pre>{/if}
          <div class="fhead">{detail.files.length} file{detail.files.length === 1 ? '' : 's'} changed</div>
          <ul class="files">
            {#if tree}{@render fileTree(tree, 0)}{/if}
          </ul>
        {/if}
      </aside>
    {/if}
  </div>
</div>

<!-- One list of commit actions, drawn twice: as the row's context menu and as
     the button strip under the commit's details. -->
{#snippet actions(sha: string, asMenu = false)}
  {@const items = [
    { icon: 'copy', label: 'Copy SHA', run: () => copySha(sha), show: true },
    { icon: 'git-compare', label: 'Compare with HEAD', run: () => compare(sha, head), show: !!head && sha !== head },
    { icon: 'pin', label: marked === sha ? 'Clear Compare Selection' : 'Select for Compare', run: () => markForCompare(sha), show: true },
    { icon: 'diff', label: `Compare with Selected (${short(marked)})`, run: () => compare(marked, sha), show: !!marked && marked !== sha },
  ]}
  {#each items.filter((it) => it.show) as it (it.label)}
    {#if asMenu}
      <button type="button" class="mitem" role="menuitem" onclick={() => act(it.run)}>
        <i class="codicon codicon-{it.icon}" aria-hidden="true"></i>{it.label}
      </button>
    {:else}
      <button type="button" class="cact" title={it.label} onclick={it.run}>
        <i class="codicon codicon-{it.icon}" aria-hidden="true"></i>{it.label}
      </button>
    {/if}
  {/each}
{/snippet}

{#if menu}
  <div class="gmenu" role="menu" tabindex="-1" bind:this={menuEl} style="left: {menu.x}px; top: {menu.y}px" onkeydown={onMenuKey}>
    {@render actions(menu.sha, true)}
  </div>
{/if}

{#if toast}<div class="gtoast">{toast}</div>{/if}

<style>
  .graph {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: #1e1e1e;
    color: #c5c8c6;
    font-size: 12px;
  }
  .ghead {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px 10px;
    padding: 5px 10px;
    border-bottom: 1px solid #404040;
    background: #252525;
    flex: none;
  }
  .repo { font-weight: 600; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { color: #9d9d9d; }
  .btn {
    margin-left: auto;
    background: #2d2d2d;
    color: #c5c8c6;
    border: 1px solid #505050;
    border-radius: 3px;
    padding: 2px 8px;
    cursor: pointer;
  }
  .btn:hover { background: #3a3a3a; }
  .ghead .btn { margin-left: 0; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .seg { display: inline-flex; }
  .seg .btn { border-radius: 0; }
  .seg .btn:first-child { border-radius: 3px 0 0 3px; }
  .seg .btn:last-child { border-radius: 0 3px 3px 0; border-left: 0; }
  .seg .btn[aria-pressed='true'] { background: #04395e; color: #fff; }
  .hits { color: #c5c8c6; white-space: nowrap; }
  .branchpick { position: relative; }
  .branchpick > .btn { display: inline-flex; align-items: center; gap: 4px; max-width: 260px; white-space: nowrap; }
  .branchpick > .btn b { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
  .branchpick > .btn .codicon { font-size: 12px; }
  .branchpick > .btn.on { border-color: #e5c07b; }
  /* Over the lanes, which have a z-index of their own. */
  .drop { position: absolute; top: calc(100% + 4px); left: 0; z-index: 5; }
  .shortcuts { display: flex; gap: 6px; }
  .remotes { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; cursor: pointer; }
  .remotes input { margin: 0; }
  .offer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
    flex: none;
    padding: 4px 10px;
    background: #2d2d2d;
    border-bottom: 1px solid #404040;
  }
  .offer .btn { margin-left: 0; }
  .hiddenlist { flex: none; margin: 0; padding: 4px 0; max-height: 40%; overflow-y: auto; list-style: none; background: #252525; border-bottom: 1px solid #404040; }
  .hiddenlist li { display: flex; align-items: center; gap: 6px; padding-right: 10px; }
  .hiddenlist .btn { flex: none; margin-left: 0; }
  .hiddenlist .add { max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hiddenlist .hit { display: flex; flex: 1; min-width: 0; gap: 10px; padding: 2px 10px; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
  .hiddenlist .hit:hover, .hiddenlist .hit:focus-visible { background: #04395e; }
  .hiddenlist span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hiddenlist small, .hiddenlist code { flex: none; color: #9d9d9d; }
  .jump {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
    flex: none;
    padding: 5px 10px;
    background: #04395e;
  }
  .jump .btn { margin-left: 0; }
  /* Matches stand out by a bar as well as by colour; the rest only dims. */
  .finding .row:not(.match):not(.sel) > * { opacity: 0.55; }
  .row.match { background: #3a3420; box-shadow: inset 3px 0 0 #e5c07b; }
  .row.match.sel { background: #5a4a1c; }
  .marks { position: relative; flex: none; width: 8px; background: #252525; overflow: hidden; }
  .marks i { position: absolute; left: 1px; right: 1px; height: 2px; background: #e5c07b; }
  .marks i.now { height: 4px; background: #fff; }
  .marks b { position: absolute; bottom: 0; left: 0; font-size: 9px; line-height: 1; color: #e5c07b; }
  .search {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
    background: #1e1e1e;
    border: 1px solid #505050;
    border-radius: 3px;
    padding: 0 4px;
    width: min(340px, 40%);
  }
  .search:focus-within { border-color: #0e639c; }
  .search .codicon { color: #8a8a8a; font-size: 12px; }
  .search input {
    flex: 1;
    min-width: 0;
    background: none;
    border: 0;
    outline: none;
    color: inherit;
    font: inherit;
    padding: 2px 0;
  }
  .sclear { border: 0; background: none; color: #8a8a8a; cursor: pointer; padding: 0; line-height: 1; }
  .sclear:hover { color: #c5c8c6; }
  .markpill {
    background: #2d2d2d;
    color: #c586c0;
    border: 1px solid #c586c0;
    border-radius: 10px;
    padding: 0 6px;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }
  .rows:focus { outline: none; }
  .rows:focus-visible { outline: 1px solid #4aa3df; outline-offset: -1px; }
  .rows:focus-visible .row.sel { outline: 1px solid #0e639c; outline-offset: -1px; }
  .row.marked { box-shadow: inset 2px 0 0 #c586c0; }
  .badge.base { background: #3a2a3a; border-color: #c586c0; color: #c586c0; }
  .more {
    display: block;
    width: 100%;
    padding: 6px 12px;
    border: 0;
    border-top: 1px solid #333;
    background: #232323;
    color: #4aa3df;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .more:hover { background: #2a2a2a; }
  .cacts { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
  .cact {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: #2d2d2d;
    color: #c5c8c6;
    border: 1px solid #505050;
    border-radius: 3px;
    padding: 1px 6px;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }
  .cact:hover { background: #3a3a3a; }
  .gmenu {
    position: fixed;
    z-index: 130;
    min-width: 200px;
    padding: 4px 0;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 5px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.55);
  }
  .mitem {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 4px 12px;
    border: 0;
    background: none;
    color: #c5c8c6;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .mitem:hover, .mitem:focus { background: #04395e; outline: none; }
  .note { padding: 8px 12px; color: #8a8a8a; }
  .note.err { color: #e06c75; }
  .body { display: flex; flex: 1; min-height: 0; }
  .rows {
    position: relative;
    flex: 1;
    min-width: 0;
    overflow: hidden auto;
  }
  .list { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
  .view { position: relative; flex: 1; min-height: 0; display: flex; }
  .body.stacked { flex-direction: column; }
  .strip {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    height: 22px;
    padding: 0 8px 0 11px;
    border-bottom: 1px solid #333;
    background: #232323;
    font-size: 11px;
    overflow: hidden;
  }
  .lname { display: flex; align-items: center; gap: 5px; min-width: 0; white-space: nowrap; }
  .lname i { flex: none; width: 14px; border-radius: 2px; }
  .lname b { font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
  .lname small { color: #949494; font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
  .basepick {
    margin-left: auto;
    flex: 0 1 auto;
    min-width: 40px;
    max-width: 130px;
    background: #2d2d2d;
    color: #949494;
    border: 1px solid #505050;
    border-radius: 3px;
    font: inherit;
    height: 18px;
  }
  /* The lanes are scenery: every click belongs to the row behind them. */
  /* Above the rows: `contain` makes each row a layer of its own, and its background would cover the lines. */
  .lanebox { z-index: 1; position: absolute; top: 0; left: 0; width: var(--lanes); overflow: hidden; pointer-events: none; contain: strict; }
  .lanes { position: absolute; top: 0; }
  .ring { fill: none; stroke-width: 1.5; }
  .headring { stroke: #c5c8c6; }
  .ring.self { stroke: #fff; stroke-width: 2.5; }
  .ring.parent { stroke: #fff; }
  .ring.child { stroke: #fff; stroke-dasharray: 3 2; }
  .away { position: absolute; right: 0; width: 12px; height: 24px; line-height: 24px; font-size: 12px; background: #1e1e1e; }
  .away.left { right: auto; left: 0; }
  .lanebar { z-index: 1; position: absolute; left: 0; bottom: 0; overflow: auto hidden; scrollbar-width: thin; scrollbar-color: #5a5a5a #1e1e1e; }
  .lanebar > div { height: 1px; }
  .rows.barred { padding-bottom: 12px; } /* the last row scrolls clear of the lane bar */
  .grip { z-index: 2; touch-action: none; }
  .grip:hover, .grip:active { background: #0e639c; }
  .lanegrip { position: absolute; top: 0; bottom: 0; width: 5px; cursor: col-resize; }
  .detailgrip { flex: none; width: 5px; cursor: col-resize; }
  .stacked .detailgrip { width: auto; height: 5px; cursor: row-resize; }
  /* A bar of its own, always there while a commit is selected: over the rows it hid subjects. */
  .cues { flex: none; display: flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border-top: 1px solid #333; background: #232323; overflow: auto hidden; scrollbar-width: none; }
  .cue { flex: none; white-space: nowrap; padding: 1px 7px; border: 1px solid #6a6a6a; border-radius: 9px; background: #333; color: #e4e4e4; font: inherit; font-size: 11px; }
  button.cue { cursor: pointer; }
  button.cue:hover { background: #0e639c; }
  /* Outlined, not filled: the row background belongs to search and selection. */
  .rel { flex: 0 1 auto; min-width: 46px; overflow: hidden; text-overflow: ellipsis; padding: 0 5px; border: 1px solid #c5c8c6; border-radius: 8px; background: #1e1e1e; color: #e4e4e4; font-size: 11px; }
  .rel.child { flex: none; min-width: 0; border-style: dashed; }
  .finding .row:not(.match):not(.sel) > .rel { opacity: 1; }
  .tiny .rel .role, .tiny .sha { display: none; }
  .more-refs { flex: none; }
  .tiny .row { gap: 4px; }
  .row {
    contain: strict; /* fixed size: a tag on one row must not lay out the other thousands */
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    height: 24px;
    padding: 0 12px 0 var(--lanes);
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
  }
  .row:hover { background: #2a2a2a; }
  .row.sel { background: #37373d; }
  .subject { flex: 1 1 160px; min-width: 160px; overflow: hidden; text-overflow: ellipsis; }
  .tight .author, .tight .date { display: none; }
  .tight .sha { margin-left: auto; }
  .tight .badge { max-width: 110px; }
  .author, .date, .sha { color: #8a8a8a; flex: none; }
  .sha { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  /* Author and date sit at the right edge, so the subject owns the slack. */
  .author { margin-left: auto; }
  .badge {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 11px;
    border: 1px solid transparent;
  }
  .badge.head { background: #0e639c; color: #fff; }
  .badge.local { background: #2d2d2d; border-color: #505050; }
  .badge.remote { background: #2d2d2d; border-color: #505050; color: #949494; }
  .badge.tag { background: #3a3020; border-color: #e58520; color: #e58520; }
  .badge.quiet { background: none; border: 1px dashed #505050; color: #8a8a8a; }
  .detail {
    flex: none;
    border-left: 1px solid #404040;
    background: #232323;
    overflow: auto;
    padding: 8px 10px 16px;
  }
  .stacked .detail { border-left: 0; border-top: 1px solid #404040; }
  .dhead { display: flex; align-items: flex-start; gap: 6px; }
  .dsubject { font-weight: 600; flex: 1; }
  .close { margin-left: 0; padding: 0 5px; }
  .meta { color: #949494; margin-top: 3px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .bodytext {
    margin: 8px 0 0;
    padding: 6px 8px;
    background: #1e1e1e;
    border: 1px solid #404040;
    border-radius: 3px;
    white-space: pre-wrap;
    color: #b5b5b5;
  }
  .fhead { margin: 12px 0 4px; color: #8a8a8a; }
  .files { list-style: none; margin: 0; padding: 0; }
  .files li { display: flex; align-items: center; }
  .files li:hover { background: #2a2a2a; }
  .frow {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    padding: 2px 0;
    cursor: pointer;
  }
  .fname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fname.dir { color: #b5b5b5; }
  .ficon { width: 14px; height: 14px; flex: none; }
  .chev {
    flex: none;
    width: 10px;
    color: #949494;
    display: inline-block;
    transition: transform 0.1s;
  }
  .chev.open { transform: rotate(90deg); }
  /* The action group is the row's hover affordance, so it holds its width at
     all times: appearing out of nowhere would reflow the name mid-click. */
  .factions { flex: none; display: flex; visibility: hidden; }
  .files li:hover .factions,
  .files li:focus-within .factions { visibility: visible; }
  .fact {
    border: 0;
    background: none;
    color: #6e7681;
    cursor: pointer;
    padding: 0 3px;
    font: inherit;
    line-height: 1;
  }
  .fact:hover { color: #c5c8c6; }
  .st { flex: none; width: 12px; text-align: center; color: #949494; }
  .st.A { color: #8bc34a; }
  .st.M { color: #e58520; }
  .st.D { color: #e06c75; }
  .st.R { color: #4aa3df; }
  .gtoast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    background: #272727;
    border: 1px solid #404040;
    border-radius: 6px;
    padding: 6px 14px;
    color: #c5c8c6;
    z-index: 120;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);
  }
</style>
