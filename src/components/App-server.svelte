<script lang="ts">
  import { toClipboard } from '../lib/clipboard';
  import { startHandoffResponder } from '../lib/link-handoff';
  import { openExternal, externalHref, openViaAnchor } from '../lib/open-external';
  import { IS_MAC, setServedRoot } from '../lib/link-gestures';
  import { locOf, navBack, navForward, pushNav } from '../lib/nav-history';
  import { headingLineForAnchor } from '../lib/markdown';
  import { EditorView } from '@codemirror/view';
  import FileTree from './server/FileTree.svelte';
  import Breadcrumbs from './server/Breadcrumbs.svelte';
  import MarkdownTab from './server/MarkdownTab.svelte';
  import CodeTab from './server/CodeTab.svelte';
  import SourceControlPanel from './server/SourceControlPanel.svelte';
  import TreeComparePanel from './server/TreeComparePanel.svelte';
  import DiffTab from './server/DiffTab.svelte';
  import MergeTab from './server/MergeTab.svelte';
  import MediaTab from './server/MediaTab.svelte';
  import { mediaKindOf } from '../lib/media-kind';
  import SaveAsModal from './server/SaveAsModal.svelte';
  import WorkspaceBrowser from './server/WorkspaceBrowser.svelte';

  interface Tab {
    path: string;
    name: string;
    // 'media' is a read-only image or PDF preview. It holds no content: the
    // preview streams the bytes itself and follows the file's mtime.
    kind: 'md' | 'code' | 'diff' | 'merge' | 'graph' | 'media' | 'search' | 'settings' | 'keybindings' | 'exercises';
    // `pinned` predates pinned tabs and means "not a preview": a permanent tab
    // the next single click will not recycle. It stays named so because the
    // session snapshot stores it under that key.
    pinned: boolean;
    // VS Code's Pin: the tab sits at the left of its strip, shows a pin, and
    // survives Close Others, Close All and Close to the Right. Always also
    // `pinned`, so a pinned tab is never a preview.
    sticky?: boolean;
    content: string;
    savedContent: string;
    mtimeMs: number;
    // Disk moved under a buffer that has unsaved edits. Never set on a clean
    // buffer — that one is reloaded silently instead.
    stale?: boolean;
    binary?: boolean;
    error?: string;
    // A text file past /api/file's cap. `prompt` asks before loading (VS
    // Code's "Open Anyway"), `loading` streams it with a progress bar, `open`
    // shows it in the read-only large file viewer. A file within the user's
    // limit but past the cap streams straight into the normal editor and loses
    // this field when it lands.
    large?: { size: number; phase: 'prompt' | 'loading' | 'open' | 'failed'; loaded: number; error?: string };
    // A reload could not read this file back (missing, refused, server down).
    // The tab is kept so nothing is lost: with a saved draft it shows the
    // draft as unsaved edits, without one it shows the error. The next
    // freshness check tries the read again and clears this when it works.
    restoreFailed?: string;
    // A blank Alt+N buffer never written to disk. `path` is a synthetic
    // `untitled:` key until Save As assigns a real one.
    untitled?: boolean;
    // Set by a search-result click; consumed by CodeTab to scroll + select.
    // `word` is the identifier a navigation resolved to. The destination
    // editor finds and selects it, so a jump ends looking at the symbol rather
    // than at a line number that happens to contain it.
    reveal?: { line: number; seq: number; endLine?: number; select?: { from: number; to: number }; word?: string; col?: [number, number] };
    // A file as it stood at a commit: real content, no path to write back to.
    ro?: boolean;
    // A dbt compiled SQL tab: editable, never saved, never dirty. `compiled` is the last compiler
    // output; while `content` differs from it the user has edited it and refreshes leave it alone.
    scratch?: boolean;
    compiled?: string;
    // The bare file name, for when `name` carries a decoration the editor must
    // not see. Grammar is detected off the end of the string, so a tab titled
    // `app.js @ v1.2` reads as extension `js @ v1.2` and gets no language.
    fileName?: string;
    // Present on kind === 'diff' tabs: which repo/file/side the tab shows.
    git?: { repo: string; path: string; from?: string; staged: boolean; untracked: boolean; base?: string; baseLabel?: string; to?: string; toLabel?: string };
    // Present on kind === 'diff' tabs opened by a compare command: two
    // arbitrary inputs instead of a git side. Either column can be a path on
    // disk or text that lives in memory only — pasted content, or the buffer of
    // an unsaved tab, which `rightTab` names so edits can flow back into it.
    cmp?: { leftPath?: string; leftText?: string; leftLabel: string; rightPath?: string; rightText?: string; rightLabel: string; rightTab?: string };
    // Present on kind === 'merge' tabs: which conflicted file to resolve. The
    // tab holds no content of its own — the merge view owns the three sides
    // and the working copy it writes back.
    merge?: { repo: string; path: string };
    // Present on kind === 'graph' tabs: which repository's history to draw.
    // goTo is a commit the graph should go to; the graph clears it on arrival.
    graph?: { repo: string; goTo?: string };
    // Present on kind === 'search' tabs (search editor): the query only. The
    // results are re-run from it on every mount, never stored.
    search?: SearchOpts;
    // Search editor only: result lines edited and not yet written to their
    // files. Not persisted; it drives the dirty dot and the close prompt.
    edited?: boolean;
  }

  import OutlinePanel from './server/OutlinePanel.svelte';
  import type { OutlineNode } from '../lib/code-outline';
  import { wrapPref } from '../lib/wrap-pref.svelte';
  import { initTabViewState, toggleWrapFor, renameTabView, tabViewOf, patchTabView, pinnedLangFor, pinLangFor, autoLangFor } from '../lib/tab-view-state.svelte';
  import { renameHistory, pruneHistory } from '../lib/tab-history';
  import { describeFor, shebangLang, extensionFor } from '../lib/lang-detect';
  import { loadLangAssociations } from '../lib/lang-assoc.svelte';
  import { runBeforeSave } from '../lib/save-participants';
  import { setting, writeUserSetting } from '../lib/settings-schema.svelte';
import { registerCommands, runCommand, hasRunner, isRecording, domContext, resolve as resolveKey, label as kbLabel, labelSuffix as kbSuffix, DEFAULTS as KB_DEFAULTS } from '../lib/keybindings.svelte';
  import { toggleInlayHints } from '../lib/lsp/inlay';
  import { filterLangModes } from '../lib/lang-mode-list';

  const folder = new URLSearchParams(location.search).get('folder') ?? '';
  // The old folder this workspace moved from, when the server sent an old link here.
  const movedFrom = new URLSearchParams(location.search).get('moved-from');
  if (movedFrom !== null) {
    const here = new URL(location.href);
    here.searchParams.delete('moved-from');
    history.replaceState(history.state, '', here);
  }

  // Per-tab word wrap, diff view mode and scroll position. Scoped to the
  // workspace, and initialised before any tab mounts so the first editor built
  // reads its own remembered state rather than the app-wide default.
  initTabViewState(folder);

  // Which view the left sidebar shows. Both stay mounted (CSS-hidden) so the
  // explorer keeps its expanded folders and search keeps its results.
  let sideView = $state<'explorer' | 'search' | 'compare' | 'exercises'>('explorer');
  // A breadcrumb segment's right-click opens the Explorer's own menu for it.
  let fileTree = $state<{ openMenuFor: (path: string, type: 'dir' | 'file', x: number, y: number, anchor?: HTMLElement | null) => void } | undefined>();
  function crumbMenu(e: MouseEvent, path: string, type: 'dir' | 'file') {
    e.preventDefault();
    fileTree?.openMenuFor(path, type, e.clientX, e.clientY, e.currentTarget instanceof HTMLElement ? e.currentTarget : null);
  }

  // Outline lives as a collapsible section at the bottom of the explorer, VS
  // Code style. Collapsed by default; the choice is remembered per workspace.
  const OUTLINE_KEY = `ghmd.outlineOpen:${folder}`;
  let outlineOpen = $state(
    (() => {
      try { return localStorage.getItem(OUTLINE_KEY) === '1'; }
      catch { return false; }
    })()
  );
  function toggleOutline(force?: boolean) {
    outlineOpen = force ?? !outlineOpen;
    try { localStorage.setItem(OUTLINE_KEY, outlineOpen ? '1' : '0'); }
    catch { /* private mode — section just won't persist */ }
  }
  // Handle on the panel, so the header's collapse-all button can drive the
  // fold state that lives inside it.
  let outlinePanel = $state<{ toggleFoldAll: () => void } | undefined>(undefined);
  let revealSeq = 0;

  // Which view the bottom panel shows; the terminal keeps running when hidden.
  let bottomView = $state<'terminal' | 'problems' | 'ports' | 'lsp' | 'dbt'>('terminal');
  // Which view the right panel shows. Chat only counts while it is turned on.
  let rightView = $state<'scm' | 'chat'>('scm');
  const rightShown = $derived(rightView === 'chat' && teach.settings['chat.enabled'] ? 'chat' : 'scm');
  // Chat needs about 480 px to be readable: widen a narrower panel the first
  // time only, so a width the user picks afterwards is kept.
  function showChat() {
    layout.showRight = true;
    rightView = 'chat';
    if (layout.chatWidened) return;
    layout.chatWidened = true;
    layout.rightW = Math.max(layout.rightW, Math.min(480, window.innerWidth * 0.6));
  }
  function onRightTabKey(e: KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    if (rightShown === 'chat') rightView = 'scm'; else showChat();
    document.getElementById(`right-tab-${rightView}`)?.focus();
  }

  // ---- Quick open: centred modal, Ctrl/Cmd+Shift+F files, Ctrl/Cmd+Shift+X commands ----
  let qoQuery = $state('');
  let qoOpen = $state(false);
  let qoResults = $state<{ path: string }[]>([]);
  // Surfaced in the modal instead of being swallowed: a failed lookup used to
  // leave an empty dropdown that was indistinguishable from "no matches".
  let qoError = $state('');
  let qoLoading = $state(false);
  // Which mode the current results were fetched under. The mode flips the
  // instant the query string changes, but results arrive a round-trip later —
  // without this tag, files left over from the previous query paint under the
  // folder glyph, and picking one hands a file path to "open workspace here".
  let qoResultsMode = $state<'file' | 'folder'>('file');
  let qoSel = $state(0);
  let qoSeq = 0;

  // One modal, four modes, chosen by prefix — VS Code's scheme: bare text
  // searches files, `>` is the command palette, `#` the folder picker (which
  // the palette's Open Folder commands switch it to), `@` the symbol list of
  // whatever file is on screen.
  let qoFolderAction = $state<'same' | 'tab' | 'window'>('same');
  // The language list has no sigil, as in VS Code: it is only ever opened for
  // one code tab, whose view key is held here while it is on screen.
  let qoLangKey = $state<string | null>(null);
  // `:` is go to line, as in VS Code (`:40`, `:40:7`), except while the ref
  // picker is on screen: only openRefPicker (the status bar branch button and
  // the Checkout Branch command) turns this on, so a typed `:40` can never
  // offer to create a branch. Which repository the picker acts on is filled in
  // before the modal opens; the modal itself stays repo-agnostic.
  let qoRefPicker = $state(false);
  let qoMode = $derived(
    qoLangKey !== null
      ? 'lang'
      : qoQuery.startsWith('>')
      ? 'cmd'
      : qoQuery.startsWith('#')
        ? 'folder'
        : qoQuery.startsWith('@')
          ? 'symbol'
          : qoQuery.startsWith(':')
            ? qoRefPicker ? 'ref' : 'line'
            : 'file'
  );
  let qoTerm = $derived(qoMode === 'lang' ? qoQuery.trim() : qoQuery.replace(/^[>#@:]\s*/, '').trim());

  // Which repository the ref picker acts on is filled in before the modal
  // opens; the modal itself stays repo-agnostic.
  type RefRow = { name: string; kind: 'local' | 'remote' | 'tag'; sha: string; author: string; when: string; subject: string };
  let qoRefRepo = $state('');
  let qoRefHead = $state('');
  let qoRefs = $state<RefRow[]>([]);
  // Never show results that belong to a mode other than the one being typed.
  let qoShown = $derived(qoResultsMode === qoMode ? qoResults : []);

  // Blame is a window-wide preference kept in the user's settings.json, so the
  // toggle writes the setting and every open editor follows it.
  function toggleBlame() {
    void writeUserSetting('gh-md-editor.git.blame.gutter', !setting<boolean>('gh-md-editor.git.blame.gutter'));
  }

  // The trailing annotation on the cursor's line, toggled separately from the
  // column: it costs no width, so it is the one people leave on.
  function toggleInlineBlame() {
    void writeUserSetting('git.blame.editorDecoration.enabled', !setting<boolean>('git.blame.editorDecoration.enabled'));
  }

  // Version badge + self-upgrade. The server decides whether upgrading is even
  // allowed — a source checkout must not be replaced by the published build,
  // and a tunnelled server mints a new url and token on restart, which would
  // strand this page — so the badge can say why instead of failing late.
  let serverVersion = $state<string | null>(null);
  let upgradable = $state(false);
  let upgradeReason = $state<string | null>(null);
  let upgradeState = $state<'idle' | 'running' | 'failed'>('idle');
  let upgradeNote = $state('');

  async function loadVersion() {
    try {
      const r = await fetch('/api/version', { cache: 'no-store' });
      if (!r.ok) return;
      const v = await r.json();
      serverVersion = v.version ?? null;
      upgradable = !!v.upgradable;
      upgradeReason = v.reason ?? null;
    } catch { /* offline or mid-restart: the badge keeps its last value */ }
  }

  // The upgrade replaces this server with a freshly fetched one, so the page it
  // is serving dies with it. The npm fetch happens first and is the slow part —
  // the port stays up throughout it — then the old process goes down and the
  // new one binds the same port. Watching for down-then-up rather than for a
  // version change is deliberate: --force can legitimately land on the same
  // version, and a version-only watch would hang there forever.
  async function upgradeServer() {
    if (upgradeState === 'running') return;
    upgradeState = 'running';
    upgradeNote = 'fetching the latest release…';
    try {
      const r = await fetch('/api/upgrade', { method: 'POST' });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body?.error ?? `HTTP ${r.status}`);
    } catch (e) {
      upgradeState = 'failed';
      upgradeNote = String((e as Error)?.message ?? e);
      return;
    }
    let sawDown = false;
    for (let i = 0; i < 180; i++) {
      await new Promise((done) => setTimeout(done, 1000));
      try {
        const r = await fetch('/api/version', { cache: 'no-store' });
        if (!r.ok) throw new Error(String(r.status));
        // Answering again after a gap means the replacement is listening, and
        // it is serving a different bundle than the one running this code.
        if (sawDown) return location.reload();
      } catch {
        sawDown = true;
        upgradeNote = 'server restarting — waiting for it to come back…';
      }
    }
    upgradeState = 'failed';
    upgradeNote = 'timed out waiting for the server. Check ~/.cache/gh-md-editor/logs/upgrade.log';
  }

  const COMMANDS: { id?: string; label: string; hint?: string; run: () => void }[] = [
    { label: 'Open Workspace…', hint: 'this tab', run: () => { browse = { mode: 'workspace', action: 'same' }; } },
    { label: 'Open Workspace in New Tab', run: () => { browse = { mode: 'workspace', action: 'tab' }; } },
    { label: 'Open Workspace in New Window', run: () => { browse = { mode: 'workspace', action: 'window' }; } },
    { label: 'Open File…', run: () => { browse = { mode: 'file', action: 'same' }; } },
    { label: 'Close All Editor Tabs', run: closeAllTabs },
    { label: 'Close Other Editor Tabs', run: () => closeOtherTabs() },
    { label: 'Pin Editor', hint: 'active tab', run: () => { if (activeGroup.activePath) setSticky(activeGroupId, activeGroup.activePath, true); } },
    { label: 'Unpin Editor', hint: 'active tab', run: () => { if (activeGroup.activePath) setSticky(activeGroupId, activeGroup.activePath, false); } },
    { label: 'Git Graph', hint: 'anchored repo', run: () => openGraph(gitAnchor) },
    { id: 'search.action.openNewEditor', label: 'Search Editor: Open New', run: () => openSearchEditorFromContext() },
    { label: 'Preferences: Open Settings', hint: 'settings this editor reads', run: () => openSettings() },
    { id: 'workbench.action.openGlobalKeybindings', label: 'Preferences: Open Keyboard Shortcuts', run: () => openKeybindings() },
    { label: 'Preferences: Open User Settings (JSON)', hint: '~/.config/gh-md-editor/settings.json', run: () => void openSettingsJson('user') },
    { label: 'Preferences: Open Workspace Settings (JSON)', hint: '.vscode/settings.json', run: () => void openSettingsJson('workspace') },
    { label: 'Open Git Repository…', hint: 'anchor for every git panel', run: () => window.dispatchEvent(new CustomEvent('gmd:open-repo-picker')) },
    { label: 'Refresh Explorer', run: () => window.dispatchEvent(new CustomEvent('gmd:refresh-explorer')) },
    { id: 'workbench.files.action.showActiveFileInExplorer', label: 'Reveal Active File in Explorer', hint: 'active tab', run: () => revealActiveFile() },
    { label: 'Refresh Outline', run: refreshOutline },
    { label: 'Show Outline', run: () => { layout.showLeft = true; sideView = 'explorer'; toggleOutline(true); } },
    { id: 'workbench.action.files.newUntitledFile', label: 'New Untitled File', run: () => newUntitledTab() },
    { label: 'Change Language Mode', hint: 'active code editor', run: changeLanguageMode },
    { label: 'Rainbow CSV: Align Columns', hint: 'active .csv/.tsv file', run: () => csvCommand('align') },
    { label: 'Rainbow CSV: Shrink Columns', hint: 'undo Align padding', run: () => csvCommand('shrink') },
    { label: 'Rainbow CSV: RBQL Query', hint: 'SQL-like query over the active .csv/.tsv', run: () => csvCommand('query') },
    { label: 'Copy Path of Active File', hint: 'absolute', run: () => void copyActivePath(false) },
    { label: 'Copy Relative Path of Active File', hint: 'from the workspace folder', run: () => void copyActivePath(true) },
    { label: 'Copy Link to Active File', hint: 'opens this workspace and file', run: () => void copyActiveLink() },
    { id: 'editor.action.formatDocument', label: 'Format Document', run: () => window.dispatchEvent(new CustomEvent('gmd:format-document')) },
    { id: 'editor.action.selectHighlights', label: 'Select All Occurrences', run: () => window.dispatchEvent(new CustomEvent('gmd:select-all-occurrences')) },
    { label: 'Compare Active File With…', run: () => { if (compareSource()) browse = { mode: 'compare', action: 'same' }; } },
    { label: 'Compare Active File With Clipboard', run: () => void compareWithClipboard() },
    { label: "Open Diff's File at This Commit", hint: 'active diff, side shown', run: () => openActiveDiffAt('this') },
    { label: "Open Diff's File at Base Commit", hint: 'active diff, old side', run: () => openActiveDiffAt('base') },
    { label: "Open Diff's File", hint: 'active diff, working copy', run: openActiveDiffFile },
    { label: 'Go to Line…', hint: ': in quick open', run: () => qoShow(':') },
    { label: 'Checkout Branch…', hint: 'anchored repository', run: () => void openRefPicker(gitAnchor) },
    { label: 'Toggle Hidden Values', hint: '.env files', run: () => window.dispatchEvent(new CustomEvent('gmd:toggle-cloak')) },
    { label: 'Toggle Git Blame', hint: 'code editors', run: toggleBlame },
    { label: 'Toggle Inline Blame', hint: 'current line, code editors', run: toggleInlineBlame },
    { label: 'Toggle Inlay Hints', hint: 'this session, inverts editor.inlayHints.enabled', run: toggleInlayHints },
    // The app-wide default, not the active tab: Alt/Opt+Z stays per tab, and a
    // tab that already has its own override keeps it.
    { label: 'Toggle Word Wrap Default', hint: 'all editors', run: () => wrapPref.toggle() },
    { label: 'Toggle Preview Tabs', hint: 'single click reuses one italic tab', run: () => togglePreviewTabs() },
    { label: 'Upgrade Server', hint: 'restarts — kills terminal sessions', run: () => void upgradeServer() },
    // The palette has no sub-list, so the bare command narrows the palette to
    // the per-kind entries below; each of those then asks for the folder.
    { label: 'Start Language Server…', hint: 'TypeScript or Python', run: () => qoShow('>Start Language Server: ') },
    { label: 'Python: Select Interpreter', run: () => window.dispatchEvent(new CustomEvent('gmd:select-interpreter')) },
    { label: 'Go: Choose Go Environment', hint: 'the go toolchain gopls uses', run: () => window.dispatchEvent(new CustomEvent('gmd:select-go')) },
    { label: 'Language Server: Restart', hint: "active file's server", run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'restart' } })) },
    { label: 'Language Server: Stop', hint: "active file's server", run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'stop' } })) },
    { label: 'Language Server: Show Log', hint: "active file's server", run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'log' } })) },
    { label: 'Language Server: Show Disk Use', hint: 'downloads and Java indexes', run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'caches' } })) },
    { label: 'Language Server: Clear Unused Caches', hint: 'Java indexes no server uses', run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'clear-caches' } })) },
    { label: 'Language Server: Stop All', hint: 'every running server', run: () => window.dispatchEvent(new CustomEvent('gmd:lsp-command', { detail: { action: 'stop-all' } })) },
  ];
  // Commands the window-level key handler runs (onKey below). Editor commands
  // bound under editorTextFocus are CodeMirror's: only their titles register.
  const editorOwned = new Set(KB_DEFAULTS.filter((d) => d.when === 'editorTextFocus').map((d) => d.command));
  const paletteId = (label: string) => 'gmd.palette.' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  registerCommands(COMMANDS.map((c) => ({ id: c.id ?? paletteId(c.label), label: c.label, run: c.id && editorOwned.has(c.id) ? undefined : c.run })));
  registerCommands([
    { id: 'workbench.action.navigateBack', label: 'Go Back', run: () => goNav(-1) },
    { id: 'workbench.action.navigateForward', label: 'Go Forward', run: () => goNav(1) },
    { id: 'workbench.action.files.save', label: 'File: Save', run: () => { if (activeTab) void saveTab(activeTab).then(() => window.dispatchEvent(new CustomEvent('gmd:git-refresh'))); } },
    { id: 'workbench.action.closeActiveEditor', label: 'View: Close Editor', run: () => { if (activeGroup.activePath) closeTab(activeGroup, activeGroup.activePath); } },
    { id: 'editor.action.toggleWordWrap', label: 'View: Toggle Word Wrap', run: () => { if (activeGroup.activePath) toggleWrapFor(activeGroup.activePath); } },
    { id: 'workbench.action.toggleSidebarVisibility', label: 'View: Toggle Explorer Sidebar', run: () => { layout.showLeft = !layout.showLeft; } },
    { id: 'workbench.action.toggleAuxiliaryBar', label: 'View: Toggle Right Panel', run: () => { layout.showRight = !layout.showRight; } },
    { id: 'gmd.view.toggleSourceControl', label: 'View: Toggle Source Control Sidebar', run: () => {
      const front = layout.showRight && rightShown === 'scm';
      rightView = 'scm';
      layout.showRight = !front;
    } },
    ...(teach.settings['chat.enabled'] ? [{ id: 'gmd.view.showChat', label: 'View: Show Chat', run: showChat }, { id: 'gmd.chat.new', label: 'Chat: New Chat', run: () => { showChat(); window.dispatchEvent(new CustomEvent('gmd:new-chat-form')); } }] : []),
    { id: 'workbench.action.togglePanel', label: 'View: Toggle Bottom Panel', run: () => { layout.showBottom = !layout.showBottom; } },
    { id: 'workbench.action.terminal.focus', label: 'Terminal: Focus Terminal', run: () => {
      // A hidden panel focuses its shell on reveal (or spawns one if none
      // exists); an already visible one is told to take focus.
      layout.showBottom = true;
      bottomView = 'terminal';
      requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('gmd:focus-terminal')));
    } },
    { id: 'workbench.action.replaceInFiles', label: 'Search: Replace in Files', run: () => {
      // Sidebar search with replace open, seeded with a one-line selection.
      const sel = (window.getSelection?.()?.toString() ?? '').trim();
      layout.showLeft = true;
      sideView = 'search';
      window.dispatchEvent(new CustomEvent('gmd:focus-search', { detail: { seed: sel.includes('\n') ? '' : sel, replace: true } }));
    } },
    { id: 'search.action.focusNextSearchResult', label: 'Search: Next Result', run: () => window.dispatchEvent(new CustomEvent('gmd:search-step', { detail: 1 })) },
    { id: 'search.action.focusPreviousSearchResult', label: 'Search: Previous Result', run: () => window.dispatchEvent(new CustomEvent('gmd:search-step', { detail: -1 })) },
    { id: 'workbench.action.quickOpen', label: 'Go to File (Quick Open)', run: () => qoShow('') },
    { id: 'workbench.action.showCommands', label: 'Show All Commands', run: () => qoShow('>') },
    { id: 'workbench.action.terminal.new', label: 'Terminal: Create New Terminal', run: () => {
      layout.showBottom = true;
      bottomView = 'terminal';
      window.dispatchEvent(new CustomEvent('gmd:new-terminal'));
    } },
    { id: 'gmd.panel.grow', label: 'Grow Bottom Panel', run: () => { if (layout.showBottom) layout.bottomH = clamp(layout.bottomH + 40, 80, window.innerHeight * 0.8); } },
    { id: 'gmd.panel.shrink', label: 'Shrink Bottom Panel', run: () => { if (layout.showBottom) layout.bottomH = clamp(layout.bottomH - 40, 80, window.innerHeight * 0.8); } },
  ]);
  // Listed in the palette and registered for key bindings, while exercises are on.
  // The ids of the old Today and Progress pages stay, for key bindings that name them; both open Home.
  const HOME_PAGES = [['today', 'Home', 'home'], ['exercises', 'All Exercises', 'exercises'], ['map', 'Map', 'map'], ['sessions', 'Focus', 'sessions'], ['progress', 'Full History', 'home'], ['sync', 'Sync', 'sync']] as const;
  const EXERCISE_COMMANDS: { id: string; label: string; hint?: string; run: () => void }[] = [
    { id: 'gmd.exercises.openHome', label: 'Exercises: Open Home', run: () => openExercisesHome() },
    // The page is set first: the home reads the address when it mounts.
    ...HOME_PAGES.map(([id, name, page]) => ({ id: `gmd.exercises.${id}`, label: `Exercises: ${name}`, run: () => { if (id === 'progress') home.history = true; goPage(page); openExercisesHome(); } })),
    // The Sync page scrolls to the part asked for; removing still needs its own confirmation there.
    ...HOST_ENTRIES.map(([part, label]) => ({ id: `gmd.exercises.hostData.${part}`, label, run: () => { hostAsk.part = part; goPage('sync'); openExercisesHome(); } })),
    { id: 'gmd.exercises.showInList', label: 'Exercises: Show Current Item in Exercises', run: () => toList(currentId()) },
    { id: 'gmd.exercises.showOnMap', label: 'Exercises: Show Current Item on Map', run: () => { if (!mapInFront()) toMap(currentId()); } },
    { id: 'gmd.exercises.openCurrent', label: 'Exercises: Open Current Exercise', run: () => openMove(currentId()).run() },
    { id: 'gmd.exercises.copyLink', label: 'Exercises: Copy Link to Current Exercise', run: () => copyCurrentExerciseLink() },
    { id: 'gmd.exercises.reveal', label: 'Exercises: Reveal current exercise in home', run: () => revealCurrentExercise() },
    { id: 'gmd.exercises.revealInMap', label: 'Exercises: Reveal current exercise in Map', run: () => revealCurrentExercise('map') },
  ];
  // One entry per kind the server knows, so a kind added there shows up here.
  let allCommands = $derived([
    ...COMMANDS,
    ...(teach.settings['exercises.enabled'] ? EXERCISE_COMMANDS : []),
    ...LSP_KINDS.map((k) => {
      // A never-downloaded server missing from PATH: say how to install it
      // instead of asking for a folder it cannot start in.
      const install = missingInstall(k);
      return install
        ? {
            label: `Start Language Server: ${k.label} (not installed)`,
            hint: install,
            run: () => alert(`${k.label} is not on PATH and is never downloaded.\n\nInstall it with:\n${install}`),
          }
        : {
            label: `Start Language Server: ${k.label}`,
            hint: 'pick a folder',
            run: () => { browse = { mode: 'lsp' as const, action: 'same' as const, kind: k.kind }; },
          };
    }),
  ]);
  let qoCommands = $derived(
    qoTerm ? allCommands.filter((c) => c.label.toLowerCase().includes(qoTerm.toLowerCase())) : allCommands
  );

  async function qoSearch() {
    // Commands and symbols are filtered in memory; only files and folders
    // involve the server.
    if (qoMode === 'cmd' || qoMode === 'symbol' || qoMode === 'ref' || qoMode === 'lang' || qoMode === 'line') { qoSel = 0; return; }
    // Pin the mode at request time: the box can flip between send and receive.
    const mode = qoMode === 'folder' ? 'folder' : 'file';
    if (!qoTerm) {
      qoResults = [];
      qoResultsMode = mode;
      qoError = '';
      qoLoading = false;
      qoSel = 0;
      return;
    }
    const seq = ++qoSeq;
    qoLoading = true;
    const qs = new URLSearchParams({ q: qoTerm, path: folder || '.' });
    // Folder mode reuses the same endpoint; the server derives the directory
    // set from its cached file list rather than spawning a second scan.
    if (mode === 'folder') qs.set('dirs', '1');
    try {
      const r = await fetch(`/api/quickopen?${qs}`);
      if (!r.ok) throw new Error(`server returned ${r.status}`);
      const d = await r.json();
      if (seq !== qoSeq) return; // a newer keystroke owns the list
      qoResults = d.files ?? [];
      qoResultsMode = mode;
      qoError = '';
      qoSel = 0;
    } catch (err) {
      if (seq !== qoSeq) return;
      qoResults = [];
      qoResultsMode = mode;
      qoError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === qoSeq) qoLoading = false;
    }
  }

  // ---- Recently opened, so an empty query still offers somewhere to go ----
  const RECENT_FILES_KEY = 'ghmd.recentFiles';
  const RECENT_WS_KEY = 'ghmd.recentWorkspaces';
  const RECENT_OPEN_KEY = 'ghmd.recentOpen';
  // Deep enough to cover a week of hopping between checkouts, shallow enough
  // that the collapsed section stays a jump-off point rather than a history.
  const RECENT_WS_MAX = 10;
  function readList<T>(key: string): T[] {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? '[]');
      return Array.isArray(v) ? (v as T[]) : [];
    } catch {
      return [];
    }
  }
  // Files are recorded with the workspace they were opened from, so switching
  // workspaces does not offer paths that no longer resolve.
  let recentFiles = $state<{ folder: string; path: string }[]>(readList(RECENT_FILES_KEY));
  let recentWorkspaces = $state<string[]>(readList(RECENT_WS_KEY));

  function noteRecentFile(path: string) {
    const home = folder || '.';
    const next = [{ folder: home, path }, ...recentFiles.filter((r) => r.path !== path || r.folder !== home)];
    recentFiles = next.slice(0, 40);
    localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(recentFiles));
  }

  // Most recent first, stored absolute. Waits for the root to arrive because
  // the relative form is ambiguous the moment it is written down: `code-gh .`
  // resolves to the folder "`.`", which named nothing and read as a bug. The
  // stored list is read rather than the reactive one so writing the result
  // cannot re-trigger this effect, and mapping it through toAbsPath migrates
  // whatever the old relative-path builds left behind.
  let notedWorkspace = false;
  $effect(() => {
    const home = folder;
    if (!rootInfo || notedWorkspace) return;
    notedWorkspace = true;
    const abs = toAbsPath(home);
    const prior = readList<string>(RECENT_WS_KEY).map(toAbsPath);
    const old = movedFrom && toAbsPath(movedFrom.replace(/\/+$/, ''));
    const next = [abs, ...prior.filter((w) => w !== abs && w !== old)].slice(0, RECENT_WS_MAX);
    recentWorkspaces = next;
    localStorage.setItem(RECENT_WS_KEY, JSON.stringify(next));
  });

  // Collapsed by default, and the choice is global rather than per-folder: the
  // list is identical in every workspace, unlike the outline it sits above.
  let recentOpen = $state(localStorage.getItem(RECENT_OPEN_KEY) === '1');
  function toggleRecent() {
    recentOpen = !recentOpen;
    localStorage.setItem(RECENT_OPEN_KEY, recentOpen ? '1' : '0');
  }

  // Rows read as "name  parent", so sibling checkouts stay distinguishable.
  function wsName(p: string) {
    const parts = p.replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || p;
  }
  function wsParent(p: string) {
    const parts = p.replace(/\/+$/, '').split('/');
    parts.pop();
    return parts.join('/');
  }

  // Entries are never probed for existence: a folder that moved is still worth
  // showing, because the name is the reminder. Removal is by hand.
  let rwMenu = $state<{ x: number; y: number; path: string } | null>(null);
  function writeRecentWorkspaces(next: string[]) {
    recentWorkspaces = next;
    localStorage.setItem(RECENT_WS_KEY, JSON.stringify(next));
  }
  function forgetWorkspace(p: string) {
    rwMenu = null;
    writeRecentWorkspaces(recentWorkspaces.filter((w) => w !== p));
  }
  function clearWorkspaces() {
    rwMenu = null;
    writeRecentWorkspaces([]);
  }

  // A renamed or moved file keeps its identity. Tabs are keyed by path, so
  // every open reference has to follow it — otherwise the tab survives as a
  // ghost pointing at a name that no longer resolves, and saving it recreates
  // the file at the old location.
  $effect(() => {
    const on = (e: Event) => {
      const moves = (e as CustomEvent<{ moves: { from: string; to: string }[] }>).detail?.moves ?? [];
      if (!moves.length) return;
      const remap = (p: string) => {
        for (const m of moves) {
          if (p === m.from) return m.to;
          // A moved folder drags every path underneath it along.
          if (p.startsWith(`${m.from}/`)) return m.to + p.slice(m.from.length);
        }
        return p;
      };
      for (const g of groups) {
        for (const t of g.tabs) {
          const next = remap(t.path);
          if (next === t.path) continue;
          renameTabView(t.path, next);
          renameHistory(t.path, next);
          t.path = next;
          t.name = next.split('/').pop() ?? t.name;
        }
        if (g.activePath) g.activePath = remap(g.activePath);
        if (g.mru) g.mru = g.mru.map(remap);
      }
      recentFiles = recentFiles.map((r) => ({ ...r, path: remap(r.path) }));
      localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(recentFiles));
    };
    window.addEventListener('gmd:paths-moved', on);
    return () => window.removeEventListener('gmd:paths-moved', on);
  });

  // A closed tab's undo history is let go, whichever close path removed it.
  $effect(() => {
    pruneHistory(new Set(groups.flatMap((g) => g.tabs.map((t) => t.path))));
  });

  function flattenOutline(
    list: OutlineNode[],
    depth = 0,
    out: { node: OutlineNode; depth: number }[] = []
  ): { node: OutlineNode; depth: number }[] {
    for (const n of list) {
      out.push({ node: n, depth });
      flattenOutline(n.children, depth + 1, out);
    }
    return out;
  }

  // Every mode reduces to the same row shape, so the modal renders one list
  // and never has to know which mode produced it.
  let qoItems = $derived.by<QoItem[]>(() => {
    if (qoMode === 'cmd') {
      return qoCommands.map((c) => ({
        key: `cmd:${c.label}`,
        label: c.label,
        detail: [('id' in c && c.id ? kbLabel(c.id) : ''), c.hint].filter(Boolean).join(' · '),
        glyph: '›',
        run: c.run,
      }));
    }
    if (qoMode === 'lang') {
      // Captured now: picking closes the modal, which clears qoLangKey before
      // the row's action runs.
      const viewKey = qoLangKey ?? '';
      return filterLangModes(qoTerm).map((m) => ({
        key: `lang:${m.value ?? ''}`,
        label: m.label,
        codicon: m.value === null ? 'sparkle' : undefined,
        run: () => window.dispatchEvent(new CustomEvent('gmd:set-language', { detail: { viewKey, lang: m.value } })),
      }));
    }
    if (qoMode === 'ref') {
      const needle = qoTerm.toLowerCase();
      const rows = needle ? qoRefs.filter((r) => r.name.toLowerCase().includes(needle)) : qoRefs;
      const items: QoItem[] = rows.map((r) => ({
        key: `ref:${r.kind}:${r.name}`,
        label: r.name,
        detail: [r.sha, r.author, r.when, r.subject].filter(Boolean).join(' · '),
        ...(r.name === qoRefHead ? { glyph: '●' } : { codicon: r.kind === 'tag' ? 'tag' : r.kind === 'remote' ? 'cloud' : 'git-branch' }),
        run: () => void gitCheckout(qoRefRepo, r.name),
      }));
      // The typed name doubles as a new-branch offer, but only while it is not
      // already a ref — otherwise the create row shadows the one meant to be
      // picked.
      // Never for a bare number: that is a line number typed out of habit.
      if (qoTerm && !/^\d+(:\d*)?$/.test(qoTerm) && !qoRefs.some((r) => r.name === qoTerm)) {
        items.unshift({
          key: `ref:new:${qoTerm}`,
          label: `Create branch “${qoTerm}”`,
          detail: `branching from ${qoRefHead || 'HEAD'}`,
          codicon: 'add',
          run: () => void gitBranch(qoRefRepo, qoTerm),
        });
      }
      return items;
    }
    if (qoMode === 'line') {
      const m = /^(\d+)(?::(\d*))?$/.exec(qoTerm);
      const t = activeTab;
      if (!m || !t || (t.kind !== 'code' && t.kind !== 'md') || t.binary || t.error) return [];
      const line = Math.max(1, Number(m[1]));
      const col = m[2] ? Math.max(1, Number(m[2])) : 0;
      return [{
        key: `line:${line}:${col}`,
        label: col ? `Go to line ${line}, column ${col}` : `Go to line ${line}`,
        detail: t.name,
        glyph: ':',
        // Columns are 1-based here, as typed; the reveal wants a 0-based offset.
        run: () => { t.reveal = { line, seq: ++revealSeq, ...(col ? { col: [col - 1, col - 1] as [number, number] } : {}) }; },
      }];
    }
    if (qoMode === 'symbol') {
      const needle = qoTerm.toLowerCase();
      return flattenOutline(outlineNodes)
        .filter(({ node }) => !needle || node.text.toLowerCase().includes(needle))
        .slice(0, 200)
        .map(({ node, depth }) => ({
          key: `sym:${node.line}:${node.text}`,
          label: `${'  '.repeat(depth)}${node.text}`,
          detail: `line ${node.line}`,
          glyph: '#',
          run: () => outlineSelect(node),
        }));
    }
    if (qoMode === 'folder') {
      if (!qoTerm) {
        return recentWorkspaces.map((p) => ({
          key: `ws:${p}`,
          label: baseName(p) || p,
          detail: p,
          glyph: '▸',
          run: () => openWorkspaceIn(p, qoFolderAction),
        }));
      }
      return qoShown.map((r) => ({
        key: `dir:${r.path}`,
        label: r.path,
        glyph: '▸',
        run: () => {
          // Quick-open paths are relative to the anchored workspace; '.' is
          // the anchor itself.
          const target = r.path === '.' ? folder : folder ? `${folder}/${r.path}` : r.path;
          openWorkspaceIn(target, qoFolderAction);
        },
      }));
    }
    if (!qoTerm) {
      const home = folder || '.';
      return recentFiles
        .filter((r) => r.folder === home)
        .slice(0, 20)
        .map((r) => ({
          key: `recent:${r.path}`,
          label: baseName(r.path),
          detail: r.path,
          icon: fileIconUrl(baseName(r.path)),
          run: () => void openFile(r.path, { pinned: false }),
        }));
    }
    return qoShown.map((r) => ({
      key: `file:${r.path}`,
      label: baseName(r.path),
      detail: r.path,
      icon: fileIconUrl(baseName(r.path)),
      run: () => void openFile(folder ? `${folder}/${r.path}` : r.path, { pinned: false }),
    }));
  });

  let qoPlaceholder = $derived(
    qoMode === 'lang'
      ? 'Select Language Mode'
      : qoMode === 'cmd'
      ? 'Type a command name'
      : qoMode === 'folder'
        ? 'Type a folder path to open as a workspace'
        : qoMode === 'symbol'
          ? 'Type a symbol name from the active file'
          : qoMode === 'line'
            ? 'Type a line number, or line:column, to go to in the active editor'
          : qoMode === 'ref'
            ? `Switch branch in ${qoRefRepo || 'this repository'} — type a new name to create one`
            : 'Search files by name; > commands, # folders, @ symbols, : go to line'
  );

  // Never a blank panel: every empty-list case says why it is empty.
  let qoStatus = $derived(
    qoError
      ? `Search failed: ${qoError}`
      : qoLoading
        ? 'Searching…'
        : qoMode === 'lang'
          ? 'No matching languages'
          : qoMode === 'line'
          ? qoLineStatus()
          : qoMode === 'ref'
          ? 'No branches or tags in this repository'
          : qoMode === 'symbol'
            ? 'No symbols in the active file'
          : qoTerm
            ? 'No matching results'
            : qoMode === 'folder'
              ? 'No recent workspaces yet — type a path'
              : 'No recently opened files yet — type to search'
  );

  // A function, not inline: activeTab is declared further down this script.
  function qoLineStatus() {
    const t = activeTab;
    return t && (t.kind === 'code' || t.kind === 'md')
      ? `Type a line number to go to in ${t.name}, optionally line:column`
      : 'Open a text file to go to a line in it';
  }

  // Ref picker. The status bar owns which repository is anchored and hands it
  // over; refs are fetched after the modal is already on screen so a cold git
  // call never delays it.
  async function openRefPicker(repo: string) {
    qoRefRepo = repo;
    qoRefs = [];
    qoRefHead = '';
    qoShow(':');
    qoRefPicker = true;
    try {
      const r = await fetch(`/api/git/refs?repo=${encodeURIComponent(repo)}`);
      const d = await r.json();
      if (qoRefRepo !== repo) return;
      if (!r.ok) { qoError = d.error ?? `HTTP ${r.status}`; return; }
      qoRefs = d.details ?? [];
      qoRefHead = d.head ?? '';
      qoError = '';
    } catch (e) {
      qoError = e instanceof Error ? e.message : String(e);
    }
  }

  async function gitRefAction(body: Record<string, unknown>) {
    try {
      const r = await fetch('/api/git/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok) {
        // A refused checkout (dirty tree, name already taken) is the one case
        // where the modal earns its place back on screen — the message is
        // actionable and the list is still the right next thing to touch.
        qoError = d.error ?? `HTTP ${r.status}`;
        qoOpenModal();
        return;
      }
    } catch (e) {
      qoError = e instanceof Error ? e.message : String(e);
      qoOpenModal();
      return;
    }
    // Status bar, source control and the change gutters all refresh off this
    // one event rather than polling for a move they cannot see.
    window.dispatchEvent(new CustomEvent('gmd:git-changed'));
  }

  const gitCheckout = (repo: string, ref: string) => gitRefAction({ op: 'checkout', repo, ref });
  const gitBranch = (repo: string, name: string) => gitRefAction({ op: 'branch', repo, name });

  // Source-control rows open the change; this opens the file. Repo paths come
  // back relative to the served root, the same space the explorer works in.
  const openRepoFile = (repo: string, p: string) =>
    void openFile(repo ? `${repo}/${p}` : p, { pinned: false });

  function qoShow(prefix: string) {
    qoLangKey = null;
    qoRefPicker = false;
    qoQuery = prefix;
    qoResults = [];
    qoError = '';
    qoSel = 0;
    qoOpenModal();
    void qoSearch();
  }

  // Where focus was before the modal took it, so closing hands the caret back
  // instead of leaving it on <body> (where the next keystroke goes nowhere).
  let qoReturnFocus: HTMLElement | null = null;

  function qoOpenModal() {
    if (!qoOpen) {
      const a = document.activeElement;
      qoReturnFocus = a instanceof HTMLElement && a !== document.body ? a : null;
    }
    qoOpen = true;
  }

  function qoRestoreFocus() {
    const prev = qoReturnFocus;
    qoReturnFocus = null;
    if (prev?.isConnected) prev.focus({ preventScroll: true });
    // The old element may be gone or hidden (a tab switched under the modal),
    // and focus() on a hidden element silently does nothing. A frame later,
    // after any picked action has placed its own focus, fall back to the
    // active group's editor if focus is still nowhere.
    requestAnimationFrame(() => {
      if (qoOpen) return;
      const a = document.activeElement;
      if (a && a !== document.body) return;
      focusEditor();
    });
  }

  function focusEditor() {
    const gi = groups.findIndex((g) => g.id === activeGroupId);
    const sec = document.querySelectorAll<HTMLElement>('.groups > section.group')[gi];
    sec?.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true });
  }

  function qoClose() {
    const wasOpen = qoOpen;
    qoOpen = false;
    qoLangKey = null;
    qoRefPicker = false;
    qoQuery = '';
    qoResults = [];
    qoError = '';
    qoSel = 0;
    if (wasOpen) qoRestoreFocus();
  }

  // The language list for one code tab, keyed the way CodeTab keys its view
  // state. CodeTab's own button asks for it through `gmd:open-language-picker`.
  function openLanguagePicker(viewKey: string) {
    if (!viewKey) return;
    qoLangKey = viewKey;
    qoQuery = '';
    qoResults = [];
    qoError = '';
    qoSel = 0;
    qoOpenModal();
  }

  // Palette entry: the active tab of the focused group, and only when that tab
  // renders as a code editor. Anything else is a silent no-op.
  function csvCommand(action: 'align' | 'shrink' | 'query') {
    const t = activeTab;
    if (!t || t.kind !== 'code') return;
    window.dispatchEvent(new CustomEvent('gmd:csv', { detail: { viewKey: t.path, action } }));
  }

  function changeLanguageMode() {
    const t = activeTab;
    if (!t || t.kind !== 'code' || t.binary || t.error) return;
    openLanguagePicker(t.path);
  }

  $effect(() => {
    const on = (e: Event) => {
      const key = (e as CustomEvent<{ viewKey?: string }>).detail?.viewKey;
      if (key) openLanguagePicker(key);
    };
    window.addEventListener('gmd:open-language-picker', on);
    return () => window.removeEventListener('gmd:open-language-picker', on);
  });

  // The status bar's problem counts open the Problems tab of the bottom panel.
  $effect(() => {
    const on = () => { bottomView = 'problems'; layout.showBottom = true; };
    window.addEventListener('gmd:show-problems', on);
    return () => window.removeEventListener('gmd:show-problems', on);
  });

  function qoPickItem(item: QoItem) {
    qoClose();
    item.run();
  }

  // A plain click on an external link leaves in a window (or a tab, per
  // gh-md-editor.links.openIn); Cmd-, Ctrl- and Shift-clicks are the browser's. Capture phase so a component that stops
  // the click cannot let it fall through to a plain navigation; no component
  // handles cross-origin anchors itself, and same-origin ones (in-app ?file=
  // links, heading anchors, relative .md links) are never touched. Without
  // this, a bare anchor in the preview or a hover navigates the IDE tab away.
  $effect(() => {
    const on = (e: MouseEvent) => {
      const href = externalHref(e);
      if (!href) return;
      e.preventDefault();
      openExternal(href);
    };
    window.addEventListener('click', on, true);
    return () => window.removeEventListener('click', on, true);
  });

  // The way out to the browser's own context menu: always on a link, and
  // anywhere with Shift held, whatever menu the IDE has there. Only the IDE's
  // handlers are skipped, so the browser carries on. A terminal is left out: it
  // shows the browser's menu already, and xterm's handler is what puts Copy and
  // Paste in it. Shift+F10 is the keyboard's menu key, not a Shift-click.
  $effect(() => {
    const on = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.('.xterm, [data-link-menu]')) return;
      const mouse = e.button === 2 || (IS_MAC && e.ctrlKey);
      if (mouse && (e.shiftKey || el?.closest?.('a[href]'))) e.stopImmediatePropagation();
    };
    window.addEventListener('contextmenu', on, true);
    return () => window.removeEventListener('contextmenu', on, true);
  });

  function workspaceUrl(path: string) {
    return `${location.pathname}?folder=${encodeURIComponent(path)}`;
  }

  // Same anchor semantics as "Open workspace here", with VS Code's three
  // destinations: this tab, a browser tab, a separate browser window.
  function openWorkspaceIn(path: string, how: 'same' | 'tab' | 'window') {
    const url = workspaceUrl(path);
    if (how === 'tab') window.open(url, '_blank');
    else if (how === 'window') openViaAnchor(url, 'window');
    else location.href = url;
  }

  // The palette's three Open Folder entries differ only in where the chosen
  // folder lands, so they all reopen the modal in folder mode with that intent
  // remembered.
  function startFolderMode(how: 'same' | 'tab' | 'window') {
    qoFolderAction = how;
    qoShow('#');
  }

  // VS Code-style workspace browser: absolute-path navigation that can leave
  // the served root (that is the point — /api/browse exists for it).
  let browse = $state<{ mode: 'workspace' | 'file' | 'compare' | 'lsp'; action: 'same' | 'tab' | 'window'; kind?: LspKind } | null>(null);

  function browseStartPath(at = folder): string {
    if (at.startsWith('/')) return at; // already an absolute anchor
    const r = rootInfo?.root;
    if (!r) return at || '/';
    const s = rootInfo?.sep ?? '/';
    return at ? r + s + at.split('/').join(s) : r;
  }

  // Inside the served root the short relative form keeps URLs and session
  // keys identical to what every existing workspace uses; outside it stays
  // absolute, which the server accepts everywhere.
  function toWorkspacePath(abs: string): string {
    const r = rootInfo?.root;
    if (!r) return abs;
    if (abs === r) return '';
    const s = rootInfo?.sep ?? '/';
    if (abs.startsWith(r + s)) return abs.slice(r.length + 1).split(s).join('/');
    return abs;
  }

  // The inverse of toWorkspacePath. Recents are held absolute so a row names a
  // real folder rather than whichever relative shorthand happened to open it.
  function toAbsPath(rel: string): string {
    if (rel.startsWith('/')) return rel;
    const r = rootInfo?.root;
    if (!r) return rel;
    const s = rootInfo?.sep ?? '/';
    if (!rel || rel === '.') return r;
    return r + s + rel.split('/').join(s);
  }

  function browsePick(abs: string) {
    const b = browse;
    browse = null;
    if (!b) return;
    const p = toWorkspacePath(abs);
    if (b.mode === 'workspace') openWorkspaceIn(p, b.action);
    else if (b.mode === 'lsp') void startLspFrom(b.kind ?? 'tsgo', p);
    else if (b.mode === 'compare') {
      const t = compareSource();
      if (t) openCompare(compareAgainst(t, { path: p, label: baseName(p) }));
    } else void openFile(p, { pinned: true });
  }

  // Palette path: start, then show the panel so the new row is visible.
  async function startLspFrom(kind: LspKind, p: string) {
    const err = await startLanguageServer(kind, p);
    bottomView = 'lsp';
    layout.showBottom = true;
    if (err) alert(err);
  }

  // ---- Sidebar outline ----
  // Editors push their structure up; only the active tab's push is kept, so
  // the panel always describes what is actually on screen.
  let outlineNodes = $state<OutlineNode[]>([]);
  let outlineSubject = $state('');
  let lastOutlineAsk = '';

  $effect(() => {
    const onOutline = (e: Event) => {
      const d = (e as CustomEvent).detail as { name?: string; nodes?: OutlineNode[] } | null;
      if (!d) return;
      const active = activeTab;
      if (!active || d.name !== active.name) return;
      outlineNodes = d.nodes ?? [];
      outlineSubject = active.name;
    };
    const onDeleted = (e: Event) => {
      const paths: string[] = (e as CustomEvent).detail?.paths ?? [];
      if (paths.length) dropTabsUnder(paths);
    };
    window.addEventListener('gmd:outline', onOutline);
    window.addEventListener('gmd:paths-deleted', onDeleted);
    return () => {
      window.removeEventListener('gmd:outline', onOutline);
      window.removeEventListener('gmd:paths-deleted', onDeleted);
    };
  });

  // Switching tabs (or restoring a session) leaves the sidebar describing the
  // wrong file until the new editor happens to push. Clear and ask instead of
  // waiting — mounted editors answer the request immediately.
  $effect(() => {
    const nm = activeTab?.name ?? '';
    // Guard on a plain variable, not reactive state: the active tab's object is
    // written to constantly (content, mtime, reveal) and every write re-runs
    // this effect. Without the guard those re-runs wipe the outline that was
    // just delivered — which is exactly what happens during session restore.
    if (nm === lastOutlineAsk) return;
    lastOutlineAsk = nm;
    outlineNodes = [];
    outlineSubject = nm;
    const ask = () => window.dispatchEvent(new CustomEvent('gmd:outline-request'));
    ask();
    // A restored tab only mounts once its content comes back from the server,
    // which routinely lands after this effect has already asked. Keep asking on
    // a short schedule until an editor answers, then stop. Reads of
    // `outlineNodes` inside the timer are untracked, so this cannot self-retrigger.
    let tries = 0;
    const poll = setInterval(() => {
      if (outlineNodes.length || ++tries > 8) clearInterval(poll);
      else ask();
    }, 300);
    return () => clearInterval(poll);
  });

  function outlineJump(line: number) {
    const t = activeTab;
    if (t) t.reveal = { line, seq: ++revealSeq };
  }

  // Double-click selects the whole declaration rather than parking the cursor
  // on its first line — the offsets ride along on the node the panel drew.
  function outlineSelect(node: OutlineNode) {
    const t = activeTab;
    if (t) t.reveal = { line: node.line, seq: ++revealSeq, select: { from: node.from, to: node.to } };
  }

  function refreshOutline() {
    window.dispatchEvent(new CustomEvent('gmd:outline-request'));
  }

  // `code-gh` in the integrated terminal, relayed here by the terminal view.
  // A folder replaces the workspace (in this tab with -r, a new one without);
  // a file opens pinned, since asking for it by name is a deliberate act.
  $effect(() => {
    const onOpenRequest = (e: Event) => {
      const d = (e as CustomEvent).detail as
        { kind?: string; path?: string; reuse?: boolean; line?: number; endLine?: number; word?: string; col?: [number, number]; preview?: boolean } | null;
      if (!d?.path) return;
      if (d.kind === 'folder') { openWorkspaceIn(d.path, d.reuse ? 'same' : 'tab'); return; }
      // A server may name an in-root file by its absolute path; the short
      // form is the tab key, so this finds the tab already open for it.
      const path = toWorkspacePath(d.path);
      // Remember where the jump left from, for Go Back.
      const from = activeTab;
      if (from && (from.kind === 'code' || from.kind === 'md') && !from.untitled && !from.path.startsWith('gmd-')) pushNav(locOf(from.path));
      // A jump while reading code (go to definition, a reference, a peek's
      // open, which all name the word) opens as a preview the next jump
      // reuses, as in VS Code. Opening by name stays a deliberate, pinned act.
      void openFile(path, { pinned: !(d.word || d.preview), line: d.line, endLine: d.endLine, word: d.word, col: d.col });
    };
    window.addEventListener('gmd:open-request', onOpenRequest);
    // An unsaved buffer holding text a panel produced (dbt Preview's "Open in editor").
    const onOpenUntitled = (e: Event) => {
      const det = (e as CustomEvent<{ content?: string; lang?: string }>).detail;
      newUntitledTab(String(det?.content ?? ''), det?.lang);
    };
    window.addEventListener('gmd:open-untitled', onOpenUntitled);
    return () => { window.removeEventListener('gmd:open-request', onOpenRequest); window.removeEventListener('gmd:open-untitled', onOpenUntitled); };
  });

  import QuickOpen from './server/QuickOpen.svelte';
  import StatusBar from './server/StatusBar.svelte';
  import { toastState, info as toastInfo, error as toastError } from '../lib/toasts.svelte';
  import { focus, openedInSession } from '../lib/focus.svelte';
  import { place, setOpenExercise } from '../lib/learn-place.svelte';
  import { goMap, revealItem } from '../lib/reveal-item.svelte';
  import { copyExerciseLink, exerciseDirFor } from '../lib/exercise-link';
  import GitGraphTab from './server/GitGraphTab.svelte';
  import { estimateTokens } from '../lib/token-estimate';
  import type { QoItem } from '../lib/quickopen';
  import TerminalPanel from './server/TerminalPanel.svelte';
  import ExercisesPanel from './server/ExercisesPanel.svelte';
  import PlaceBar from './server/learn/PlaceBar.svelte';
  import ExercisesHome from './server/ExercisesHome.svelte';
  import GuideStrip from './server/learn/GuideStrip.svelte';
  let guideHeight = $state(0);
  import { hostAsk, HOST_ENTRIES } from '../lib/host-data.svelte';
  import GradeDialog from './server/GradeDialog.svelte';
  import TimerBar from './server/learn/TimerBar.svelte';
  import HoursLogged from './server/learn/HoursLogged.svelte';
  import { pomodoro } from '../lib/pomodoro.svelte';
  import ChatPanel from './server/ChatPanel.svelte';
  import { follow, read } from '../lib/live';
  import { teach, loadSettings, startEvents, confetti, movedPath, settingsReady, exerciseDirOf, exerciseCrumbBase, arrangeExercise } from '../lib/teach.svelte';
  import { currentId, mapInFront, openMove, toList, toMap } from '../lib/place-moves.svelte';
  import { reportUnsaved } from '../lib/stand-in.svelte';
  import { fleet, enterExercise, enterHome, followHistory, goPage, home, loadHome, pageOfHash, passedAgain, winLine } from '../lib/exercises-home.svelte';
  import { note } from '../lib/clip-card';
  import SearchPanel from './server/SearchPanel.svelte';
  import SearchEditorTab from './server/SearchEditorTab.svelte';
  import LargeFileView from './server/LargeFileView.svelte';
  import { streamTextFile, largeFileLimitBytes, largeDocs, BinaryFileError } from '../lib/large-file';
  import SettingsTab from './server/SettingsTab.svelte';
  import KeybindingsTab from './server/KeybindingsTab.svelte';
  import { currentWorkspace } from '../lib/lsp-control.svelte';
  import type { SearchOpts } from '../lib/search-stream';
  import PortsPanel from './server/PortsPanel.svelte';
  import LspPanel from './server/LspPanel.svelte';
  import { dbt, dbtBoot, dbtPreview, dbtTab, setDbtSeg, type DbtSeg } from '../lib/dbt/state.svelte';
  // A dbt model open in a code tab gets Query and Compiled SQL icons at the right of its group's tab
  // bar, as in the dbt VS Code extension. The open CodeTab acts on them (it holds the buffer and the
  // selection); same test as its own dbtSql. In a dbt project they show even before dbt is ready,
  // dimmed: a click then opens the dbt panel to start it, so the features never look absent.
  const dbtModelTab = (t: { path: string; kind?: string; untitled?: boolean; ro?: boolean; error?: string } | null) =>
    !!t && dbt.present && t.kind === 'code' && !t.untitled && !t.ro && !t.error
    && /\.sql$/i.test(t.path) && !t.path.startsWith('/') && !t.path.includes(':') && !/(^|\/)macros\//.test(t.path);
  function dbtTabAction(e: MouseEvent, path: string, action: 'query' | 'compiled') {
    const group = (e.currentTarget as HTMLElement).closest('section.group');
    window.dispatchEvent(new CustomEvent('gmd:dbt-tab-action', { detail: { path, group, action: action === 'compiled' && e.altKey ? 'pane' : action } }));
  }
  import { untrack, tick } from 'svelte';
  import { COMPILED_PREFIX, compiledTabKey, compiledSource, compiledTabName, compiledText, jinjaBalanced } from '../lib/dbt/compiled-tab.svelte';
  import CompiledHeader from './server/dbt/CompiledHeader.svelte';
  import { dbtMode } from '../lib/dbt/state.svelte';

  // Compiled SQL tab: a scratch code tab per model (editable, never saved), so find, occurrence
  // highlight, split, move and edits all work as on any file. CodeTab's Compile button asks for it with gmd:dbt-open-compiled.
  function openCompiled(src: string) {
    const key = compiledTabKey(src);
    for (const g of groups) if (g.tabs.some((t) => t.path === key)) { activeGroupId = g.id; g.activePath = key; return; }
    const msg = '-- compiling ' + src + ' ...\n';
    const tab: Tab = { path: key, name: compiledTabName(src), fileName: baseName(src), kind: 'code', pinned: true, content: msg, savedContent: msg, mtimeMs: 0, scratch: true, compiled: msg };
    // It opens beside the model, as VS Code's "Open to the Side": in the group right of the one showing
    // the model (reused when there is one, created when not), so the model stays visible on the left.
    const showing = (g: Group) => g.activePath === src;
    let i = showing(activeGroup) ? groups.indexOf(activeGroup) : groups.findIndex(showing);
    if (i < 0) i = Math.max(0, groups.indexOf(activeGroup));
    if (i + 1 >= groups.length) {
      const half = groups[i].size / 2;
      groups[i].size = half;
      groups.splice(i + 1, 0, { id: nextGroupId++, size: half, tabs: [], activePath: null });
      normalizeSizes();
    }
    const home = groups[i + 1];
    const at = home.tabs.findIndex((t) => t.path === home.activePath);
    home.tabs.splice(at >= 0 ? at + 1 : home.tabs.length, 0, tab);
    home.activePath = key;
    activeGroupId = home.id;
  }
  const compiledCtl = new Map<string, AbortController>();
  let compiledBusy = $state<Record<string, boolean>>({});
  async function refreshCompiled(key: string) {
    const src = compiledSource(key);
    if (!src) return;
    compiledCtl.get(key)?.abort();
    const ctl = new AbortController();
    compiledCtl.set(key, ctl);
    compiledBusy[key] = true;
    try { await refreshCompiledWith(key, src, ctl); } finally { if (compiledCtl.get(key) === ctl || !compiledCtl.has(key)) compiledBusy[key] = false; }
  }
  async function refreshCompiledWith(key: string, src: string, ctl: AbortController) {
    // dbt-core compiles the text it is sent: the open buffer if there is one, else the file on disk.
    let text = groups.flatMap((g) => g.tabs).find((t) => t.path === src)?.content;
    if (text == null) { try { text = (await (await fetch(`/api/file?path=${encodeURIComponent(src)}`, { signal: ctl.signal })).json()).content ?? ''; } catch { text = ''; } }
    let out: string | null;
    try { out = await compiledText(src, text ?? '', ctl.signal); }
    catch (e) { if ((e as Error).name === 'AbortError') return; out = '-- compile failed: ' + (e as Error).message + '\n'; }
    if (out == null || ctl.signal.aborted) return;
    compiledCtl.delete(key);
    // Edits to the compiled text are the user's scratch work: a refresh updates `compiled` but leaves
    // edited text in place until Discard edits.
    for (const g of groups) for (const t of g.tabs) if (t.path === key) {
      const edited = t.compiled != null && t.content !== t.compiled;
      t.compiled = out;
      if (!edited) t.content = out;
      t.savedContent = t.content;
    }
  }
  // Every open compiled tab refreshes on any dbt save (an upstream model or macro can change it too),
  // when the engine, its state, the target or the run mode changes, and (dbt-core, which compiles the
  // text it is sent) as its model's unsaved buffer changes, 150 ms after the last keystroke. The last state each tab compiled against is
  // kept per tab, so a tab closed and reopened with nothing else changed still compiles (a single
  // signature over all open tabs matched the earlier one and left it on "compiling ...").
  let compiledTimer: ReturnType<typeof setTimeout> | null = null;
  const compiledSig = new Map<string, string>();
  const compiledDue = new Set<string>();
  $effect(() => {
    const keys = new Set(groups.flatMap((g) => g.tabs).map((t) => t.path).filter((p) => p.startsWith(COMPILED_PREFIX)));
    const base = [dbt.saved, dbt.state, dbt.target, dbt.engine, dbtMode.incremental, dbtMode.defer, dbtMode.favorState, dbtMode.warehouse].join('|');
    const live = dbt.engine !== 'fusion';
    const sigs = new Map<string, string>();
    for (const k of keys) {
      const src = compiledSource(k)!;
      const buf = live ? groups.flatMap((g) => g.tabs).find((t) => t.path === src)?.content ?? '' : '';
      sigs.set(k, base + '|' + buf);
      // A half-typed Jinja tag would only compile to an error: wait for it to close.
      if (live && !jinjaBalanced(buf)) sigs.set(k, untrack(() => compiledSig.get(k)) ?? sigs.get(k)!);
    }
    untrack(() => {
      for (const k of [...compiledSig.keys()]) if (!keys.has(k)) compiledSig.delete(k);
      const due = [...keys].filter((k) => compiledSig.get(k) !== sigs.get(k));
      if (!due.length) return;
      for (const k of due) { compiledSig.set(k, sigs.get(k)!); compiledDue.add(k); }
      if (compiledTimer) clearTimeout(compiledTimer);
      compiledTimer = setTimeout(() => { for (const k of compiledDue) void refreshCompiled(k); compiledDue.clear(); }, 150);
    });
  });
  $effect(() => {
    const on = (e: Event) => { const p = (e as CustomEvent).detail?.path; if (typeof p === 'string' && p) openCompiled(p); };
    window.addEventListener('gmd:dbt-open-compiled', on);
    return () => window.removeEventListener('gmd:dbt-open-compiled', on);
  });
  // One dbt bottom tab with segments (DbtTab). Every deep link lands here: openLineage (Lineage
  // button, CodeLens), a preview request (Query, Preview CTE, lineage menu), openPanel (Show logs,
  // Open dbt panel) and openDbt(seg).
  let dbtPanelSeen = $state(false);
  $effect(() => { if (bottomView === 'dbt') dbtPanelSeen = true; });
  const showDbt = (seg?: DbtSeg) => { if (seg) setDbtSeg(seg); bottomView = 'dbt'; layout.showBottom = true; };
  $effect(() => { if (dbt.openLineage) showDbt('lineage'); });
  $effect(() => { if (dbtPreview.req) showDbt('preview'); });
  $effect(() => { if (dbt.openPanel) showDbt('info'); });
  $effect(() => { if (dbtTab.open) showDbt(); });
  $effect(() => { void dbtBoot(); });
  import ProblemsPanel from './server/ProblemsPanel.svelte';
  import { LSP_KINDS, lspLabel, missingInstall, startLanguageServer, type LspKind } from '../lib/lsp-control.svelte';
  import { setShareHost } from '../lib/lsp/doc-share';
  import { fileIconUrl, folderIconUrl } from '../lib/file-icons';
  import { TAB_DND_MIME, PATH_DND_MIME } from '../lib/dnd';
  import { tabDirLabels, dropSlot } from '../lib/tab-strip';

  // ---- Layout shell: VS Code-style panels (explorer / secondary side bar / bottom panel) ----
  interface LayoutState {
    leftW: number;
    rightW: number;
    bottomH: number;
    outlineH: number;
    showLeft: boolean;
    showRight: boolean;
    showBottom: boolean;
    chatWidened?: boolean;
  }
  const LAYOUT_KEY = 'ghmd.layout';
  const layoutDefaults: LayoutState = { leftW: 260, rightW: 320, bottomH: 220, outlineH: 240, showLeft: true, showRight: false, showBottom: false };
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

  // The same limits startDrag applies. A size saved on a large monitor and
  // reloaded on a small window (or a hand-edited / corrupt value) would
  // otherwise push the editor off screen with no handle left to drag back.
  function fitLayoutSizes(l: LayoutState) {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const fit = (v: unknown, dflt: number, lo: number, hi: number) =>
      Math.round(clamp(typeof v === 'number' && Number.isFinite(v) ? v : dflt, lo, hi));
    const leftW = fit(l.leftW, layoutDefaults.leftW, 140, w * 0.5);
    const rightW = fit(l.rightW, layoutDefaults.rightW, 160, w * 0.6);
    const bottomH = fit(l.bottomH, layoutDefaults.bottomH, 80, h * 0.8);
    const outlineH = fit(l.outlineH, layoutDefaults.outlineH, 80, h * 0.7);
    // Assign only on change so an idle resize does not rewrite localStorage.
    if (l.leftW !== leftW) l.leftW = leftW;
    if (l.rightW !== rightW) l.rightW = rightW;
    if (l.bottomH !== bottomH) l.bottomH = bottomH;
    if (l.outlineH !== outlineH) l.outlineH = outlineH;
  }

  function loadLayout(): LayoutState {
    let l: LayoutState;
    try {
      l = { ...layoutDefaults, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') };
    } catch {
      l = { ...layoutDefaults };
    }
    fitLayoutSizes(l);
    return l;
  }
  let layout = $state<LayoutState>(loadLayout());
  $effect(() => { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); });
  $effect(() => {
    const on = () => fitLayoutSizes(layout);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  });

  // One drag handler for edges AND the corner joint: the dims flags pick which
  // dimensions follow the pointer (corner = right + bottom simultaneously).
  function startDrag(e: PointerEvent, dims: { left?: boolean; right?: boolean; bottom?: boolean; outline?: boolean }) {
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const { leftW, rightW, bottomH, outlineH } = layout;
    document.body.style.cursor =
      dims.right && dims.bottom ? 'nwse-resize' : dims.bottom || dims.outline ? 'row-resize' : 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev: PointerEvent) => {
      if (dims.left) layout.leftW = clamp(leftW + (ev.clientX - startX), 140, window.innerWidth * 0.5);
      if (dims.right) layout.rightW = clamp(rightW - (ev.clientX - startX), 160, window.innerWidth * 0.6);
      if (dims.bottom) layout.bottomH = clamp(bottomH - (ev.clientY - startY), 80, window.innerHeight * 0.8);
      // The outline sits below the tree, so dragging the handle down gives it
      // less height, not more.
      if (dims.outline) layout.outlineH = clamp(outlineH - (ev.clientY - startY), 80, window.innerHeight * 0.7);
    };
    // A drag can also end without a pointerup: the browser cancels it (touch
    // turned into a scroll, a system gesture) or the window loses focus
    // mid-drag. Without these the resize cursor and the no-select body stay
    // stuck and the panel keeps following the pointer.
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  }

  let rootInfo = $state<{ root: string; sep: string; host?: string } | null>(null);
  // The answer is in, good or bad.
  let rootAsked = $state(false);
  // Which repository every git segment in the status bar refers to. Owned here
  // rather than in the bar so palette commands can act on the same choice.
  let gitAnchor = $state('');
  // The status bar sets this when the anchored checkout is one git will not
  // open — a worktree whose link is broken, most often. The git panels are
  // handed an empty repository in that case rather than a poisoned one: they
  // fall back to the empty state that points at the status bar, which is the
  // single place carrying the reason and the command to fix it.
  let gitBlocked = $state(false);

  // ---- Editor groups: split view. Tabs live in groups; groups render side-by-side. ----
  interface Group {
    id: number;
    size: number;
    tabs: Tab[];
    activePath: string | null;
    // Tab paths in the order they were last active, most recent last. Closing
    // the active tab returns to the newest entry still open, as VS Code does
    // with workbench.editor.focusRecentEditorAfterClose, rather than to the
    // tab beside it on the strip.
    mru?: string[];
  }
  let nextGroupId = 2;
  let groups = $state<Group[]>([{ id: 1, size: 1, tabs: [], activePath: null }]);
  let activeGroupId = $state(1);

  // Recorded from activePath itself rather than at each of the many places
  // that set it (click, keyboard, quick open, Go to Definition, restore, drag),
  // so no way of activating a tab can forget to count. The list is only read
  // and written under untrack: this effect re-runs on activePath alone.
  const MRU_CAP = 50;
  $effect(() => {
    for (const g of groups) {
      const p = g.activePath;
      if (!p) continue;
      untrack(() => {
        const m = g.mru ?? [];
        if (m[m.length - 1] === p) return;
        g.mru = [...m.filter((x) => x !== p), p].slice(-MRU_CAP);
      });
    }
  });

  // The tab to show once the active one has gone from g.tabs: the most recently
  // active tab still open, else the tab now at the closed one's old slot.
  function successorTab(g: Group, closed: string, idx: number): string | null {
    const m = g.mru ?? [];
    for (let i = m.length - 1; i >= 0; i--) {
      const p = m[i];
      if (p !== closed && g.tabs.some((t) => t.path === p)) return p;
    }
    return g.tabs[Math.min(idx, g.tabs.length - 1)]?.path ?? null;
  }
  function renameInMru(oldPath: string, newPath: string) {
    for (const g of groups) if (g.mru?.includes(oldPath)) g.mru = g.mru.map((p) => (p === oldPath ? newPath : p));
  }

  let activeGroup = $derived(groups.find((g) => g.id === activeGroupId) ?? groups[0]);
  // Path relative to the anchored workspace folder, for messages.
  function relPath(p: string): string {
    return folder && p.startsWith(`${folder}/`) ? p.slice(folder.length + 1) : p;
  }
  // The dimmed folder label beside a tab's name, per group: shown only when two
  // tabs in that group share a file name, and only as much of the folder as
  // tells them apart. Unique names get none, so more tabs fit on a row.
  let tabLabels = $derived(new Map(groups.map((g) => [g.id, tabDirLabels(g.tabs.map((t) => t.path), folder)])));

  let activeTab = $derived(activeGroup.tabs.find((t) => t.path === activeGroup.activePath) ?? null);
  // A workspace outside the served root is already an absolute path, so
  // prefixing the root again would print /served/root//home/ken/dev.
  let title = $derived(
    folder && folder.startsWith('/')
      ? folder
      : rootInfo
        ? folder
          ? `${rootInfo.root}/${folder}`
          : rootInfo.root
        : folder
  );

  // Tab identity: active file first, workspace leaf second. Same ordering as
  // VS Code, and the reason is the same — a row of pinned tabs is only
  // distinguishable by whatever survives the truncation, which is the head.
  const leafOf = (p: string) => {
    const t = p.replace(/\/+$/, '');
    const i = t.lastIndexOf('/');
    return i === -1 ? t : t.slice(i + 1);
  };
  $effect(() => {
    // host:anchor, because a row of browser tabs pointed at different machines
    // is otherwise indistinguishable once the browser truncates them.
    const leaf = leafOf(title) || 'gh-md-editor';
    const anchor = rootInfo?.host ? `${rootInfo.host}:${leaf}` : leaf;
    const name = activeTab?.name;
    const left = pomodoro.titleLeft;
    document.title = pomodoro.title ?? ((left ? `${left} · ` : '') + (linkFlash ? '● ' : '') + (name ? `${name} — ${anchor}` : anchor));
  });

  // Size of the active buffer in the unit that matters when it is headed for a
  // model. A single pass over the text is cheap, but not on every keystroke of
  // a large file — so it settles first, then counts.
  let activeTokens = $state(0);
  $effect(() => {
    const t = activeTab;
    const text = t && (t.kind === 'md' || t.kind === 'code') && !t.binary ? t.content : '';
    if (!text) {
      activeTokens = 0;
      return;
    }
    const timer = setTimeout(() => { activeTokens = estimateTokens(text); }, 400);
    return () => clearTimeout(timer);
  });

  const rootReady = fetch('/api/root')
    .then((r) => r.json())
    .then((d) => { rootInfo = d; setServedRoot(String(d.root ?? ''), d.sep ?? '/'); })
    .catch(() => { /* title bar stays folder-only */ })
    .finally(() => { rootAsked = true; });

  // ---- Session persistence: reopen the same tabs/splits/panels after a
  // browser close or crash. Snapshot lives in localStorage (debounced, plus a
  // synchronous flush in beforeunload). Real files are NOT restored from the
  // cache — restore re-fetches from disk so mtimeMs stays a live freshness
  // token; a dirty buffer additionally carries its draft so a crash cannot
  // eat edits. Keyed per workspace folder.
  const SESSION_KEY = `ghmd.session:${folder}`;
  const DRAFT_CAP = 512 * 1024;
  let sessionRestored = false;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;

  function sessionSnapshot() {
    return {
      activeGroupId,
      sideView,
      bottomView,
      rightView,
      groups: groups.map((g) => ({
        id: g.id,
        size: g.size,
        activePath: g.activePath,
        mru: g.mru?.filter((p) => g.tabs.some((t) => t.path === p)),
        tabs: g.tabs.map((t) => ({
          path: t.path,
          name: t.name,
          kind: t.kind,
          pinned: t.pinned,
          sticky: t.sticky || undefined,
          git: t.git,
          // Which repository a graph tab is drawing. The restore below already
          // knew how to rebuild one and was never given the field to do it
          // with, so it fell through to the branch that looks the tab's path up
          // on disk — and dropped the tab on every reload when that missed.
          graph: t.graph && { repo: t.graph.repo },
          // A search editor's query. Without it the restore below falls through
          // to the on-disk lookup of `gmd-search:<n>` and drops the tab.
          search: t.search,
          // Which conflicted file a merge tab is resolving. Safe to bring back
          // even when the conflict is gone: the merge view re-reads git's
          // stages on mount and says so plainly when there are none left,
          // rather than showing three panes of a merge that already happened.
          merge: t.merge,
          // A compare with a column held in memory — pasted text, an unsaved
          // buffer — has nothing on disk to re-derive it from, so it
          // deliberately does not survive a reload.
          cmp: t.cmp?.leftPath && t.cmp?.rightPath ? t.cmp : undefined,
          untitled: t.untitled,
          // Untitled buffers live nowhere else; dirty files carry their draft.
          content: t.untitled && t.content.length <= DRAFT_CAP ? t.content : undefined,
          draft: !t.untitled && t.kind !== 'search' && isDirty(t) && t.content.length <= DRAFT_CAP ? t.content : undefined,
        })),
      })),
    };
  }

  // Two browser tabs on one folder share this key. A tab writes only when its
  // own snapshot has changed since its last write: otherwise a forgotten tab
  // replays its old tab list over the one in use, on its reload or close and
  // whenever a file it shows changes on disk (that re-runs the effect below
  // with an identical snapshot), and the next refresh of the tab in use
  // brings back the forgotten tab's files instead of its own.
  //
  // A changed snapshot is not enough on its own either: a tab in the
  // background still changes (a link handed to it opens a file there, a
  // watcher reloads a buffer) and its whole tab list would land on the key.
  // So only the tab the person is using writes: visible and focused. Anything
  // else parks the snapshot and writes it the moment that tab is used again,
  // at which point it is the one in use and its list is the right one to keep.
  let sessionWritten = '';
  let sessionPending: string | null = null;
  function sessionTabInUse() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }
  function writeSession(json: string) {
    if (json === sessionWritten) { sessionPending = null; return; }
    if (!sessionTabInUse()) { sessionPending = json; return; }
    sessionPending = null;
    try { localStorage.setItem(SESSION_KEY, json); sessionWritten = json; } catch { /* quota — drop */ }
  }
  function flushPendingSession() {
    if (sessionPending !== null && sessionTabInUse()) writeSession(sessionPending);
  }
  $effect(() => {
    window.addEventListener('focus', flushPendingSession);
    window.addEventListener('pointerdown', flushPendingSession, true);
    window.addEventListener('keydown', flushPendingSession, true);
    document.addEventListener('visibilitychange', flushPendingSession);
    return () => {
      window.removeEventListener('focus', flushPendingSession);
      window.removeEventListener('pointerdown', flushPendingSession, true);
      window.removeEventListener('keydown', flushPendingSession, true);
      document.removeEventListener('visibilitychange', flushPendingSession);
    };
  });

  function saveSessionNow() {
    if (!sessionRestored) return;
    clearTimeout(sessionTimer);
    writeSession(JSON.stringify(sessionSnapshot()));
  }

  $effect(() => {
    // Building the snapshot tracks every persisted field; the write itself is
    // debounced so keystrokes don't hammer localStorage.
    const json = JSON.stringify(sessionSnapshot());
    if (!sessionRestored) return;
    clearTimeout(sessionTimer);
    sessionTimer = setTimeout(() => writeSession(json), 400);
  });

  // Yield before doing anything, and always switch saving on at the end.
  // This runs from the component's own script, and a snapshot whose tabs need
  // no fetch (only Settings, say) used to restore without a single await, so
  // it ran before the rest of the script had declared `SETTINGS_TAB` and threw.
  // `sessionRestored` then stayed false, and nothing that tab did afterwards
  // was ever saved: every reload brought back the same stale snapshot.
  async function restoreSession() {
    await Promise.resolve();
    try { await restoreSessionInner(); } finally { sessionRestored = true; }
  }
  async function restoreSessionInner() {
    let snap: any = null;
    // The first visit after a move brings back the old folder's tabs and drafts.
    const saved = localStorage.getItem(SESSION_KEY) ?? (movedFrom && localStorage.getItem(`ghmd.session:${movedFrom}`));
    try { snap = JSON.parse(saved ?? 'null'); } catch { /* corrupt — fresh start */ }
    if (!Array.isArray(snap?.groups)) { sessionWritten = JSON.stringify(sessionSnapshot()); sessionRestored = true; return; }
    const restored: Group[] = [];
    // Files of an exercise that moved since: old path -> new path.
    const moves = new Map<string, string>();
    const savedPaths = new Set<string>(snap.groups.flatMap((g: any) => (g.tabs ?? []).map((t: any) => t?.path)));
    for (const g of snap.groups) {
      const grp: Group = { id: g.id, size: g.size ?? 1, tabs: [], activePath: null };
      for (const st of g.tabs ?? []) {
        if (typeof st?.path !== 'string') continue;
        // `pinned` here means "not a preview". Only an explicit false restores
        // a preview: a snapshot that never wrote the flag brings its tabs back
        // permanent, so a reload can never recycle a tab the user kept.
        let tab: Tab | null = null;
        if (typeof st.path === 'string' && st.path.startsWith(COMPILED_PREFIX)) {
          // Compiled SQL is rebuilt, never stored: the refresh effect fills it in once dbt is ready.
          const src = st.path.slice(COMPILED_PREFIX.length);
          tab = { path: st.path, name: compiledTabName(src), fileName: baseName(src), kind: 'code', pinned: true, content: '', savedContent: '', mtimeMs: 0, scratch: true, compiled: '' };
        } else if (st.untitled) {
          tab = { path: st.path, name: st.name ?? st.path, kind: 'code', pinned: true, content: st.content ?? '', savedContent: '', mtimeMs: 0, untitled: true };
        } else if (st.kind === 'diff' && st.cmp) {
          tab = { path: st.path, name: st.name ?? st.path, kind: 'diff', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0, cmp: st.cmp };
        } else if (st.kind === 'settings') {
          tab = { path: SETTINGS_TAB, name: 'Settings', kind: 'settings', pinned: true, content: '', savedContent: '', mtimeMs: 0 };
        } else if (st.kind === 'keybindings') {
          tab = { path: KEYBINDINGS_TAB, name: 'Keyboard Shortcuts', kind: 'keybindings', pinned: true, content: '', savedContent: '', mtimeMs: 0 };
        } else if (st.kind === 'exercises') {
          tab = { path: EXERCISES_TAB, name: 'Exercises', kind: 'exercises', pinned: true, content: '', savedContent: '', mtimeMs: 0 };
        } else if (st.kind === 'search' && st.search) {
          tab = { path: st.path, name: st.name ?? st.path, kind: 'search', pinned: true, content: '', savedContent: '', mtimeMs: 0, search: st.search };
        } else if (st.kind === 'graph' && st.graph) {
          tab = { path: st.path, name: st.name ?? st.path, kind: 'graph', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0, graph: st.graph };
        } else if (st.kind === 'merge' && st.merge) {
          tab = { path: st.path, name: st.name ?? st.path, kind: 'merge', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0, merge: st.merge };
        } else if (st.kind === 'diff' && st.git) {
          // Diff tabs own no content — DiffTab re-derives from git on mount.
          tab = { path: st.path, name: st.name ?? st.path, kind: 'diff', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0, git: st.git };
        } else if (st.kind === 'media' || (mediaKindOf(baseName(st.path)) && !/\.svg$/i.test(st.path))) {
          // A preview re-reads the file on mount, so nothing is fetched here.
          // The second test upgrades a picture saved by an older build as a
          // "binary file" code tab. SVG is excluded from it: an SVG saved as
          // code was opened as text on purpose.
          const to = await movedPath(st.path);
          if (to) {
            moves.set(st.path, to);
            if (savedPaths.has(to)) continue;
            savedPaths.add(to);
          }
          tab = { path: to ?? st.path, name: st.name ?? baseName(st.path), kind: 'media', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0 };
        } else {
          // A failed read used to drop the tab, and the draft with it: the next
          // snapshot no longer listed the tab, so a server blip during a reload
          // threw away unsaved work for good. Only a file that is gone with
          // nothing unsaved in it is dropped now.
          let res = null as Response | null; // assigned inside read()
          let data: any = null;
          let fail = '';
          const read = async () => {
            fail = '';
            try {
              res = await fetch(`/api/file?path=${encodeURIComponent(st.path)}`);
              data = await res.json().catch(() => ({}));
              if (!res.ok) fail = res.status === 404 ? 'not found on disk' : (data?.error ?? `HTTP ${res.status}`);
            } catch { fail = 'server unreachable'; }
            return res?.status;
          };
          const to = await read() === 404 ? await movedPath(st.path) : null;
          if (to && savedPaths.has(to)) {
            // The new place has a saved tab of its own. Only unsaved text keeps this one.
            if (typeof st.draft !== 'string') { moves.set(st.path, to); continue; }
            fail = `moved to ${to}, which is open in another tab`;
          } else if (to) {
            moves.set(st.path, to);
            savedPaths.add(to);
            renameTabView(st.path, to);
            renameHistory(st.path, to);
            st.path = to;
            await read();
          }
          const name = st.name ?? baseName(st.path);
          if (res?.status === 413 && typeof data?.size === 'number') {
            // Never reloaded on its own: a restored session should not start
            // streaming a huge file nobody has looked at yet.
            tab = { ...largeTab(st.path, name, st.pinned !== false, data.size, false), large: { size: data.size, phase: 'prompt', loaded: 0 } };
          } else if (fail) {
            if (typeof st.draft === 'string') {
              // savedContent '' and mtimeMs 0 keep the draft dirty, and a save
              // with base 0 still gets the server's overwrite check if the
              // file turns out to exist after all.
              tab = { path: st.path, name, kind: kindOf(name), pinned: true, content: st.draft, savedContent: '', mtimeMs: 0, restoreFailed: fail };
            } else if (res?.status === 404) {
              continue; // vanished since last session, nothing unsaved: drop the tab
            } else {
              tab = { path: st.path, name, kind: kindOf(name), pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: 0, error: fail, restoreFailed: fail };
            }
          } else {
            if (data.binary) {
              tab = { path: st.path, name: st.name ?? baseName(st.path), kind: 'code', pinned: st.pinned !== false, content: '', savedContent: '', mtimeMs: data.mtimeMs ?? 0, binary: true };
            } else {
              tab = {
                path: st.path,
                name: st.name ?? baseName(st.path),
                kind: kindOf(st.name ?? baseName(st.path)),
                pinned: st.pinned !== false,
                content: typeof st.draft === 'string' ? st.draft : data.content,
                savedContent: data.content,
                mtimeMs: data.mtimeMs,
              };
            }
          }
        }
        if (tab && st.sticky) { tab.sticky = true; tab.pinned = true; }
        if (tab) grp.tabs.push(tab);
      }
      settleSticky(grp);
      const nowAt = (p: any) => moves.get(p) ?? p;
      grp.activePath = grp.tabs.some((t) => t.path === nowAt(g.activePath)) ? nowAt(g.activePath) : (grp.tabs[0]?.path ?? null);
      if (Array.isArray(g.mru)) grp.mru = [...new Set<string>(g.mru.map(nowAt))].filter((p: unknown) => typeof p === 'string' && grp.tabs.some((t) => t.path === p));
      if (grp.tabs.length) restored.push(grp);
    }
    if (restored.length) {
      groups = restored;
      nextGroupId = Math.max(...restored.map((g) => g.id)) + 1;
      activeGroupId = restored.some((g) => g.id === snap.activeGroupId) ? snap.activeGroupId : restored[0].id;
    }
    if (snap.sideView === 'explorer' || snap.sideView === 'search' || snap.sideView === 'compare' || snap.sideView === 'exercises') sideView = snap.sideView;
    if (snap.bottomView === 'terminal' || snap.bottomView === 'problems' || snap.bottomView === 'ports' || snap.bottomView === 'lsp' || snap.bottomView === 'dbt') bottomView = snap.bottomView;
    // Before v0.87 Lineage, Preview and Macro chain were their own bottom tabs: restore them as the
    // dbt tab on that segment. The snapshot is not rewritten until something else changes, so it keeps
    // saying 'lineage' on every reload: seed the segment only when none is saved yet, or a segment the
    // user picked since would snap back to the old tab on each reload.
    else if (snap.bottomView === 'lineage' || snap.bottomView === 'preview' || snap.bottomView === 'macros') {
      let saved: string | null = null;
      try { saved = localStorage.getItem('gmd:dbt-segment'); } catch { /* storage blocked */ }
      if (!saved) setDbtSeg(snap.bottomView);
      bottomView = 'dbt';
    }
    if (snap.rightView === 'scm' || snap.rightView === 'chat') rightView = snap.rightView;
    // Chat used to be a bottom tab: if it was on screen, show it on the right.
    const movedChat = snap.bottomView === 'chat';
    if (movedChat && layout.showBottom) showChat();
    else if (movedChat) rightView = 'chat';
    // What came back counts as written: until this tab changes something, it
    // has nothing of its own to save over another tab's newer snapshot.
    // A moved chat does not, so the old layout is replaced and not moved again.
    sessionWritten = movedChat ? '' : JSON.stringify(sessionSnapshot());
    sessionRestored = true;
  }
  // A deep link: ?folder=<ws>&file=<path in ws>[&line=N or &line=N-M] opens
  // that file once the saved tabs are back, so it lands beside them (or
  // focuses the tab already showing it) instead of replacing the session.
  // line=N puts the caret on line N; line=N-M selects lines N through M, like
  // GitHub's #L10-L20, and that hash form (#L10 or #L10-L20) is read too when
  // no line param is given. Either way the start line is centred. The params
  // and the hash are then dropped from the address bar, so a reload restores
  // the session as usual rather than opening the file again.
  function parseLineSpec(spec: string | null): { line?: number; endLine?: number } {
    const m = spec?.trim().match(/^L?(\d+)(?:\s*[-:]\s*L?(\d+))?$/i);
    if (!m) return {};
    const a = Number(m[1]) || undefined;
    const b = m[2] ? Number(m[2]) || undefined : undefined;
    if (!a) return {};
    if (!b || b === a) return { line: a };
    return { line: Math.min(a, b), endLine: Math.max(a, b) };
  }
  // A link may name a folder: ?dir=<path>, or ?file=<path> that turns out to
  // be one. Either reveals it in the explorer instead of opening a tab. A
  // file= link with no line is checked against the tree listing first, which
  // answers only for a directory; one with a line is always a file.
  // `anchor` is a heading anchor (`other.md#some-heading` from the preview):
  // once the file is open, the tab jumps to that heading's line.
  async function openLinked(file: string, lineSpec: string | null, dir = false, anchor: string | null = null) {
    await rootReady;
    // Absolute while it is worked out, so `..` can leave the served root.
    const ws = (rootInfo?.sep === '/' ? toAbsPath(folder) : folder).replace(/\/+$/, '');
    const rel = file.replace(/^\/+/, '').replace(/\/+$/, '');
    // `..` is resolved here: a path like `a/../b/x.py` would pass for a file in `a`.
    const joined = `${ws}/${rel}`.split('/').reduce<string[]>((out, p) => {
      if (p === '..') out.pop();
      else if (p && p !== '.') out.push(p);
      return out;
    }, []).join('/');
    const path = ws.startsWith('/') ? toWorkspacePath(`/${joined}`) : joined;
    const at = dir || (!lineSpec && !anchor) ? await folderAt(path) : null;
    if (at !== null && at !== path) { await openMovedFolder(at); return; }
    if (dir || at !== null) { revealInExplorer(path); return; }
    const { line, endLine } = parseLineSpec(lineSpec);
    await openFile(path, { pinned: true, line, endLine });
    if (!anchor || line) return;
    const t = groups.flatMap((g) => g.tabs).find((x) => x.path === path);
    const heading = t?.kind === 'md' ? headingLineForAnchor(t.content ?? '', anchor) : null;
    if (heading) void openFile(path, { pinned: true, line: heading });
  }
  // The folder of a moved exercise, or of a moved set. The explorer cannot show
  // one outside the workspace: an exercise opens in its own view instead, and
  // anything else is offered as a workspace.
  async function openMovedFolder(to: string) {
    const ws = folder.replace(/\/+$/, '');
    if (!ws || ws === '.' || to.startsWith(`${ws}/`)) { revealInExplorer(to); return; }
    await settingsReady;
    await tick();
    const exercise = exerciseDirOf(to);
    if (exercise && teach.settings['exercises.enabled']) {
      window.dispatchEvent(new CustomEvent('gmd:open-exercise', { detail: { path: exercise } }));
      return;
    }
    toastError(`This folder moved to ${to}`, [{ label: 'Open folder', run: () => openWorkspaceIn(to, 'same') }], { key: 'moved-folder' });
  }
  // `path` when a folder is there, its new place when it was moved, else null.
  async function folderAt(path: string): Promise<string | null> {
    if (!path) return path;
    let movedTo: string | null = null;
    const list = async (at: string) => {
      const r = await fetch(`/api/tree?path=${encodeURIComponent(at)}&ws=${encodeURIComponent(folder)}`);
      const data = await r.json();
      if (!r.ok && at === path) movedTo = data.movedTo ?? null;
      return r.ok ? data : null;
    };
    try {
      // Ask the parent folder first: listing a file is a failed request in the console.
      const clean = path.replace(/\/+$/, '');
      const cut = clean.lastIndexOf('/');
      const entry = (await list(cut > 0 ? clean.slice(0, cut) : cut === 0 ? '/' : '.'))?.entries?.find((e: { name: string; type: string }) => e.name === clean.slice(cut + 1));
      if (entry) return entry.type === 'dir' ? path : null;
      return await list(path) ? path : movedTo;
    } catch { return null; }
  }
  // Shows the explorer and hands the path to the tree, which expands its
  // ancestors, selects, centres and flashes it. The workspace root itself
  // has no row, so for it showing the explorer is the whole reveal.
  function revealInExplorer(path: string) {
    layout.showLeft = true;
    sideView = 'explorer';
    if (!path || path === folder.replace(/\/+$/, '')) return;
    void tick().then(() => window.dispatchEvent(new CustomEvent('gmd:reveal-in-explorer', { detail: { path } })));
  }
  function revealActiveFile(path = activeGroup.activePath) {
    const t = path ? groups.flatMap((g) => g.tabs).find((x) => x.path === path) : null;
    if (!t || t.untitled || !['code', 'md', 'media'].includes(t.kind)) return;
    revealInExplorer(t.path);
  }
  async function openFromUrl() {
    const q = new URLSearchParams(location.search);
    const dirParam = q.get('dir');
    const isDir = !q.has('file') && dirParam !== null;
    const file = q.get('file') ?? dirParam;
    if (file === null) return;
    const hash = location.hash.replace(/^#/, '');
    const fromHash = /^L\d+(-L?\d+)?$/i.test(hash);
    const lineSpec = q.get('line') ?? (fromHash ? hash : null);
    q.delete('file');
    q.delete('dir');
    q.delete('line');
    q.delete('newtab');
    const qs = q.toString();
    history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : ''));
    let anchor = fromHash ? '' : hash;
    try { anchor = decodeURIComponent(anchor); } catch { /* keep it raw */ }
    await openLinked(file, lineSpec, isDir, anchor || null);
  }
  const sessionReady = restoreSession();
  // Until the saved tabs, the link's file and the settings are in, the page
  // cannot tell whether an exercise is in front.
  const exerciseKnown = Promise.allSettled([sessionReady.then(openFromUrl), settingsReady]);

  // Links opened in another tab of this browser for this same workspace are
  // handed here (src/lib/link-handoff.ts). The browser will not let this tab
  // raise itself, so its title carries a dot for a few seconds instead.
  let linkFlash = $state(false);
  let linkFlashTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const onLink = (e: Event) => {
      const d = (e as CustomEvent).detail as { file?: string; line?: string | null; dir?: boolean; anchor?: string | null } | null;
      if (d?.file) void openLinked(d.file, d.line ?? null, !!d.dir, d.anchor ?? null);
    };
    window.addEventListener('gmd:open-link', onLink);
    return () => window.removeEventListener('gmd:open-link', onLink);
  });
  $effect(() => startHandoffResponder(folder, ({ file, line, dir }) => {
    void openLinked(file, line, !!dir);
    linkFlash = true;
    clearTimeout(linkFlashTimer);
    linkFlashTimer = setTimeout(() => { linkFlash = false; }, 6000);
  }));

  function isDirty(t: Tab): boolean {
    if (t.kind === 'search') return !!t.edited;
    if (t.scratch) return false;
    return !t.binary && !t.error && t.content !== t.savedContent;
  }

  // Freshness check against disk, on VS Code's rule: a clean buffer is
  // replaced silently (CodeTab dispatches a diff rather than rebuilding the
  // editor, so undo history survives), a dirty one is only flagged. Nothing is
  // ever overwritten behind the user's back — that conflict still surfaces at
  // save time through the 409 the server already returns.
  // A tab whose read failed on reload: try again. With a draft, the disk copy
  // only becomes the saved baseline under the draft, which stays as unsaved
  // edits; without one the tab simply loads.
  // Paths with a PUT in flight; see revalidateTab.
  const savingPaths = new Set<string>();

  // The tab's exercise moved: the same tab, with its unsaved text, now edits the
  // file at its new place. False when another tab already holds that file: a
  // clean one gives way, but two unsaved copies both stay.
  function repointTab(tab: Tab, to: string): boolean {
    const from = tab.path;
    const other = groups.find((g) => g.tabs.some((t) => t !== tab && t.path === to));
    if (other) {
      const twin = other.tabs.find((t) => t.path === to)!;
      if (!isDirty(tab)) {
        const mine = groups.find((g) => g.tabs.includes(tab));
        const front = mine?.activePath === from;
        if (mine) closeTab(mine, from, true);
        if (front) { activeGroupId = other.id; other.activePath = to; }
        return false;
      }
      if (isDirty(twin)) return false;
      closeTab(other, to, true);
    }
    tab.path = to;
    renameTabView(from, to);
    renameHistory(from, to);
    for (const g of groups) if (g.activePath === from) g.activePath = to;
    renameInMru(from, to);
    toastInfo(`${tab.name} moved with its exercise. This tab now edits ${to}`, { key: `moved:${to}` });
    return true;
  }

  async function retryRestore(tab: Tab) {
    try {
      const res = await fetch(`/api/file?path=${encodeURIComponent(tab.path)}`);
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) {
        const to = await movedPath(tab.path);
        if (to && repointTab(tab, to)) return void await retryRestore(tab);
      }
      if (!res.ok) {
        tab.restoreFailed = res.status === 404 ? 'not found on disk' : (data?.error ?? `HTTP ${res.status}`);
        return;
      }
      if (tab.error) {
        tab.error = undefined;
        if (data.binary) tab.binary = true;
        else { tab.content = data.content; tab.savedContent = data.content; }
      } else if (!data.binary) {
        tab.savedContent = data.content;
      }
      tab.mtimeMs = data.mtimeMs ?? 0;
      tab.restoreFailed = undefined;
    } catch { tab.restoreFailed = 'server unreachable'; }
  }

  // False when it could not look, so the live check asks again.
  async function revalidateTab(tab: Tab, moved = false): Promise<boolean | void> {
    if (tab.restoreFailed) { await retryRestore(tab); return !tab.restoreFailed; }
    if (tab.untitled || tab.binary || tab.error || tab.large || tab.kind === 'diff' || !tab.mtimeMs) return;
    // A save in flight changes the file under this read. Without these two
    // checks the save's own write reads as someone else's, and the periodic
    // poll would raise the stale bar on a buffer that is mid-save.
    if (savingPaths.has(tab.path)) return false;
    const base = tab.mtimeMs;
    try {
      const res = await read(`/api/file?path=${encodeURIComponent(tab.path)}`);
      if (res.status === 404) {
        const to = await movedPath(tab.path);
        if (to && savingPaths.has(tab.path)) return false;
        if (to) repointTab(tab, to);
        else if (moved) return false; // the server knows its new place, so this lookup failed
        return;
      }
      if (!res.ok) return false;
      const data = await res.json();
      if (savingPaths.has(tab.path) || tab.mtimeMs !== base) return false;
      if (data.binary || typeof data.mtimeMs !== 'number' || data.mtimeMs === tab.mtimeMs) return;
      if (isDirty(tab)) { tab.stale = true; return; }
      tab.content = data.content;
      tab.savedContent = data.content;
      tab.mtimeMs = data.mtimeMs;
      tab.stale = false;
    } catch { return false; /* offline or mid-restart */ }
  }

  // An SVG is both a picture and source. It opens as a preview; this turns the
  // same tab into the text editor, in place, so the path is never open twice.
  async function openMediaAsText(tab: Tab) {
    try {
      const res = await fetch(`/api/file?path=${encodeURIComponent(tab.path)}`);
      const data = await res.json();
      if (!res.ok || data.binary) return;
      tab.content = data.content;
      tab.savedContent = data.content;
      tab.mtimeMs = data.mtimeMs;
      tab.kind = 'code';
      tab.pinned = true;
    } catch { /* leave the preview up; the button can be pressed again */ }
  }

  // Explicit discard of local edits in favour of what is on disk.
  async function reloadFromDisk(tab: Tab) {
    try {
      const res = await fetch(`/api/file?path=${encodeURIComponent(tab.path)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.binary) return;
      tab.content = data.content;
      tab.savedContent = data.content;
      tab.mtimeMs = data.mtimeMs;
      tab.stale = false;
    } catch { /* leave the banner up so it can be retried */ }
  }

  // Only the visible tab of each group is checked: a hidden buffer cannot be
  // showing stale content, and it revalidates the moment it is selected.
  let lastRevalidate = 0;
  function revalidateVisible() {
    const now = Date.now();
    if (now - lastRevalidate < 500) return;
    lastRevalidate = now;
    for (const g of groups) {
      const t = g.tabs.find((x) => x.path === g.activePath);
      if (t) void revalidateTab(t);
    }
  }

  $effect(() => {
    const onFocus = () => revalidateVisible();
    const onVisible = () => { if (document.visibilityState === 'visible') revalidateVisible(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    // A hunk reverted from a diff tab is a disk write this window made itself,
    // so no focus event follows it — the editor showing that file would keep
    // the pre-revert text until something else happened to trigger a check.
    window.addEventListener('gmd:git-refresh', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('gmd:git-refresh', onFocus);
    };
  });

  // Focus and visibility only catch changes made in another window. A command
  // run in the built-in terminal, or an agent writing files, changes disk
  // while this window keeps focus, so nothing used to notice until the user
  // clicked away and back. The server watches what is on screen and says when
  // it moved (live.ts). Then this page does the work: re-check the visible tabs (a dirty buffer is only
  // flagged stale, never overwritten), ask the explorer to re-list the folders
  // it has open, and compare git's status with the last answer. Git listeners
  // are told only when that answer moved, so an idle repository costs one
  // status call per tick and repaints nothing.
  let lastGitStatus = '';
  let lastGitRepo = '';
  // A slow answer for the repository just left must not replace the baseline of
  // the one now open: the next real change there would then go unnoticed.
  async function pollGit() {
    const repo = gitBlocked ? '' : gitAnchor;
    if (!repo) { lastGitStatus = ''; lastGitRepo = ''; return; }
    try {
      const r = await read(`/api/git/status?repo=${encodeURIComponent(repo)}`);
      const text = r.ok ? await r.text() : `HTTP ${r.status}`;
      if (repo !== (gitBlocked ? '' : gitAnchor)) return;
      // A repository switch already refreshes everything on its own; the
      // first answer for a repository is a baseline, not a change.
      const changed = repo === lastGitRepo && lastGitStatus !== '' && text !== lastGitStatus;
      lastGitRepo = repo;
      lastGitStatus = text;
      if (changed) {
        window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
        window.dispatchEvent(new CustomEvent('gmd:git-changed'));
      }
    } catch { return false; /* server restarting */ }
  }
  const visiblePaths = $derived([...new Set(groups.flatMap((g) => {
    const t = g.tabs.find((x) => x.path === g.activePath);
    return t && !t.untitled && !t.binary && !t.large && t.kind !== 'diff' ? [t.path] : [];
  }))].join('\n'));
  $effect(() => {
    const stops = (visiblePaths ? visiblePaths.split('\n') : []).map((p) => follow(`file:${p}`, async (sig) => {
      const shown = groups.flatMap((g) => g.tabs.filter((x) => x.path === p && x.path === g.activePath));
      const looks = await Promise.all(shown.map((t) => (sig !== null && sig === String(t.mtimeMs) ? true : revalidateTab(t, !!sig && /^gone:./.test(sig)))));
      return !looks.includes(false);
    }));
    return () => { for (const stop of stops) stop(); };
  });
  const gitTopic = $derived(gitBlocked ? '' : gitAnchor);
  $effect(() => {
    if (gitTopic) return follow(`git:${gitTopic}`, pollGit);
  });

  function baseName(p: string): string {
    const i = p.lastIndexOf('/');
    return i >= 0 ? p.slice(i + 1) : p;
  }

  function kindOf(name: string): 'md' | 'code' {
    return /\.(md|markdown)$/i.test(name) ? 'md' : 'code';
  }

  // Guards the single-click-then-double-click race: the first click starts the
  // fetch; the double-click upgrades the pending open to pinned instead of
  // spawning a duplicate tab.
  const pendingOpens = new Map<string, { pinned: boolean }>();

  // The preview slot: the first unpinned, unmodified tab in a group, recycled
  // so that reading down a tree does not bury the workspace in tabs.
  //
  // A diff is exempt from every opener except another diff. It is a reference
  // view — read beside the file it opens, held while a commit is picked apart —
  // so recycling it to show one of its own sides destroys the thing the click
  // was made from. Stepping down a list of changed files still recycles,
  // because there the opener is itself a diff.
  function previewIdxIn(home: { tabs: Tab[] }, opening: Tab['kind']) {
    return home.tabs.findIndex(
      (t) => !t.pinned && !isDirty(t) && (opening === 'diff' || t.kind !== 'diff')
    );
  }

  // workbench.editor.enablePreview; the palette toggle writes the setting.
  let previewTabsOn = $derived(setting<boolean>('workbench.editor.enablePreview'));
  function togglePreviewTabs() {
    void writeUserSetting('workbench.editor.enablePreview', !previewTabsOn);
  }

  // A preview stops being one the moment it is edited, as in VS Code, so the
  // italic title never sits on a buffer holding unsaved work. Every opener
  // builds tabs with `pinned: false` and leaves this pass to settle them, which
  // is also how the setting above reaches openers that never read it.
  $effect(() => {
    for (const g of groups) {
      for (const t of g.tabs) {
        if (!t.pinned && (!previewTabsOn || isDirty(t))) t.pinned = true;
      }
    }
  });

  async function openFile(path: string, opts: { pinned: boolean; line?: number; endLine?: number; word?: string; col?: [number, number] }) {
    // If open in ANY group, focus it there — duplicating a file across groups
    // would fork its content buffer and make saves ambiguous.
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === path);
      if (existing) {
        if (opts.pinned) existing.pinned = true;
        if (opts.line || opts.word) existing.reveal = { line: opts.line ?? 1, seq: ++revealSeq, endLine: opts.endLine, word: opts.word, col: opts.col };
        activeGroupId = g.id;
        g.activePath = path;
        noteRecentFile(path);
        return;
      }
    }
    const target = activeGroup;
    const pending = pendingOpens.get(path);
    if (pending) {
      if (opts.pinned) pending.pinned = true;
      return;
    }
    const opt = { pinned: opts.pinned };
    pendingOpens.set(path, opt);

    const name = baseName(path);
    let tab: Tab;
    if (mediaKindOf(name)) {
      // Decided by name, before /api/file: that endpoint caps reads at 5 MB,
      // and a PDF past the cap would fail there before it could be previewed.
      const to = await movedPath(path);
      if (to) { pendingOpens.delete(path); return openFile(to, { ...opts, pinned: opt.pinned }); }
      tab = { path, name, kind: 'media', pinned: opt.pinned, content: '', savedContent: '', mtimeMs: 0 };
      pendingOpens.delete(path);
    } else try {
      const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`);
      const data = await res.json();
      if (res.status === 413 && typeof data.size === 'number') {
        tab = largeTab(path, name, opt.pinned, data.size);
      } else if (!res.ok) {
        const to = res.status === 404 ? await movedPath(path) : null;
        if (to) return openFile(to, { ...opts, pinned: opt.pinned });
        tab = { path, name, kind: 'code', pinned: opt.pinned, content: '', savedContent: '', mtimeMs: 0, error: data.error ?? `HTTP ${res.status}` };
      } else if (data.binary) {
        tab = { path, name, kind: 'code', pinned: opt.pinned, content: '', savedContent: '', mtimeMs: data.mtimeMs ?? 0, binary: true };
      } else {
        tab = { path, name, kind: kindOf(name), pinned: opt.pinned, content: data.content, savedContent: data.content, mtimeMs: data.mtimeMs };
      }
    } catch (err) {
      tab = { path, name, kind: 'code', pinned: opt.pinned, content: '', savedContent: '', mtimeMs: 0, error: err instanceof Error ? err.message : String(err) };
    } finally {
      pendingOpens.delete(path);
    }

    // VS Code preview-tab semantics: an unpinned preview tab is replaced by the
    // next preview open. A dirty preview is treated as pinned so edits are not
    // silently discarded.
    if (opts.line || opts.word) tab.reveal = { line: opts.line ?? 1, seq: ++revealSeq, endLine: opts.endLine, word: opts.word, col: opts.col };

    const home = groups.includes(target) ? target : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (!tab.pinned && previewIdx >= 0) {
      const gone = home.tabs[previewIdx];
      home.tabs[previewIdx] = tab;
      if (gone.large && gone.path !== tab.path) dropLarge(gone.path);
    } else {
      home.tabs.push(tab);
    }
    home.activePath = tab.path;
    activeGroupId = home.id;
    noteRecentFile(tab.path);
  }

  // Go Back / Go Forward. The tab is reopened when it was closed since; it
  // comes back as a preview, the same way the jump first opened it.
  function goNav(dir: -1 | 1) {
    const cur = activeTab;
    const here = cur && (cur.kind === 'code' || cur.kind === 'md') && !cur.untitled && !cur.path.startsWith('gmd-') ? locOf(cur.path) : null;
    const to = dir < 0 ? navBack(here) : navForward(here);
    if (!to) return;
    void openFile(to.path, { pinned: false, line: to.line ?? 1, col: to.col != null ? [to.col, to.col] : undefined });
  }

  // The mouse's back and forward side buttons do the same, instead of taking
  // the whole page back in the browser's history.
  $effect(() => {
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.type === 'mouseup') goNav(e.button === 3 ? -1 : 1);
    };
    window.addEventListener('mousedown', onMouse, true);
    window.addEventListener('mouseup', onMouse, true);
    return () => {
      window.removeEventListener('mousedown', onMouse, true);
      window.removeEventListener('mouseup', onMouse, true);
    };
  });

  // A file exactly as it was at a commit. Distinct from a diff tab, which
  // shows what changed, and from opening it in the tree, which gives the
  // working copy. Keyed by repo+sha+path so two commits of one file coexist.
  // Explorer "Find in Folder...": the sidebar search scoped to that folder.
  // dir arrives as VS Code writes it, ./ plus the folder-relative path.
  function findInFolder(dir: string) {
    layout.showLeft = true;
    sideView = 'search';
    // The panel mounts with the view switch; give it a frame to listen.
    requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('gmd:focus-search', { detail: { include: dir } })));
  }

  // VS Code's "Open to the Side": a new group right of the active one, unless
  // the file is already open somewhere (openFile focuses it there instead).
  function openFileToSide(path: string, opts: { line?: number; col?: [number, number] }) {
    if (!groups.some((g) => g.tabs.some((t) => t.path === path))) {
      const i = Math.max(0, groups.findIndex((g) => g.id === activeGroupId));
      const half = groups[i].size / 2;
      groups[i].size = half;
      groups.splice(i + 1, 0, { id: nextGroupId++, size: half, tabs: [], activePath: null });
      activeGroupId = groups[i + 1].id;
      normalizeSizes();
    }
    return openFile(path, { pinned: true, ...opts });
  }

  const isTaskFile = (path: string) => path.endsWith('/.grade/task.md');

  async function openFileAtRef(repo: string, rel: string, sha: string, label: string) {
    const key = `gmd-show:${repo}:${sha}:${rel}`;
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === key);
      if (existing) {
        activeGroupId = g.id;
        g.activePath = key;
        return;
      }
    }
    const full = repo ? `${repo}/${rel}` : rel;
    let content = '';
    let error = '';
    try {
      const r = await fetch(`/api/git/show?path=${encodeURIComponent(full)}&ref=${encodeURIComponent(sha)}`);
      const d = await r.json();
      if (!r.ok) error = d.error ?? `HTTP ${r.status}`;
      else if (d.binary) error = 'Binary file.';
      else if (!d.tracked) error = `Not in ${label} — the file did not exist at that commit.`;
      else content = d.content ?? '';
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    // Always 'code': the markdown cockpit is an editing surface, and this tab
    // has nothing to edit.
    const tab: Tab = {
      path: key,
      name: `${baseName(rel)} @ ${label}`,
      fileName: baseName(rel),
      kind: 'code',
      pinned: false,
      content,
      savedContent: content,
      mtimeMs: 0,
      ro: true,
      error: error || undefined,
    };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (previewIdx >= 0) home.tabs[previewIdx] = tab;
    else home.tabs.push(tab);
    home.activePath = key;
    activeGroupId = home.id;
  }

  // A diff tab is keyed by repo+side+path so the staged and working-tree
  // views of the same file are two distinct tabs — exactly like VS Code's
  // "Index vs Working Tree" split.
  function openDiff(repo: string, file: { path: string; from?: string; staged: boolean; untracked?: boolean; base?: string; baseLabel?: string; to?: string; toLabel?: string }) {
    // The incoming sha is part of the key: the same file compared into two
    // different commits is two different diffs, not one tab to reuse.
    const key = `gmd-diff:${repo}:${file.base ? `B:${file.base}${file.to ? `:${file.to}` : ''}` : file.staged ? 'S' : 'W'}:${file.path}`;
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === key);
      if (existing) {
        activeGroupId = g.id;
        g.activePath = key;
        return;
      }
    }
    const tab: Tab = {
      path: key,
      name: `${baseName(file.path)} (${file.to ? `${file.toLabel ?? 'incoming'} vs ${file.baseLabel ?? 'base'}` : file.base ? `vs ${file.baseLabel ?? 'base'}` : file.staged ? 'staged' : 'changes'})`,
      kind: 'diff',
      pinned: false,
      content: '',
      savedContent: '',
      mtimeMs: 0,
      git: { repo, path: file.path, from: file.from, staged: file.staged, untracked: !!file.untracked, base: file.base, baseLabel: file.baseLabel, to: file.to, toLabel: file.toLabel },
    };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (previewIdx >= 0) home.tabs[previewIdx] = tab;
    else home.tabs.push(tab);
    home.activePath = key;
    activeGroupId = home.id;
  }

  // History gets a tab rather than a side panel: it wants the full width, and
  // what it opens are diffs and files, which live in tabs beside it anyway.
  // Search editor: a tab of every result for one query. VS Code allows many,
  // so each gets a fresh counter key rather than reusing an open one.
  let searchSeq = 1;
  // The search editor opened last takes keyboard focus once, in its query box,
  // so typing starts at once. Cleared after use so a tab switch back does not
  // pull focus out of wherever the user put it.
  let focusSearchPath = $state<string | null>(null);
  const searchTabName = (q: string) => `Search: ${q.length > 30 ? q.slice(0, 30) + '…' : q || '(empty)'}`;
  function openSearchEditor(opts: Partial<SearchOpts> = {}) {
    const used = new Set(groups.flatMap((g) => g.tabs.map((t) => t.path)));
    let n = searchSeq;
    while (used.has(`gmd-search:${n}`)) n++;
    searchSeq = n + 1;
    const search: SearchOpts = { q: '', matchCase: false, word: false, regex: false, include: '', exclude: '', ignored: false, ...opts };
    const tab: Tab = { path: `gmd-search:${n}`, name: searchTabName(search.q), kind: 'search', pinned: true, content: '', savedContent: '', mtimeMs: 0, search };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    home.tabs.push(tab);
    home.activePath = tab.path;
    activeGroupId = home.id;
    focusSearchPath = tab.path;
  }

  // Ctrl+Shift+Cmd+F: ask the search panel for its query first; it answers by
  // opening the editor itself. No answer (panel never mounted, or empty) falls
  // back to the active editor's selection.
  function openSearchEditorFromContext() {
    const ev = new CustomEvent('gmd:open-search-editor', { cancelable: true });
    window.dispatchEvent(ev);
    if (ev.defaultPrevented) return;
    const sel = (window.getSelection?.()?.toString() ?? '').trim();
    openSearchEditor({ q: sel.includes('\n') ? '' : sel });
  }

  // Files past /api/file's cap. A tab within the user's limit streams at once
  // and lands in the normal editor; one past it waits for Open Anyway and
  // lands in the read-only large file viewer. Streams are tracked by path so
  // Cancel and closing the tab can abort them.
  const largeLoads = new Map<string, AbortController>();
  function largeTab(path: string, name: string, pinned: boolean, size: number, autoload = true): Tab {
    const within = size <= largeFileLimitBytes();
    if (within && autoload) queueMicrotask(() => void loadLarge(path));
    return { path, name, kind: 'code', pinned, content: '', savedContent: '', mtimeMs: 0, large: { size, phase: within && autoload ? 'loading' : 'prompt', loaded: 0 } };
  }
  const liveTab = (path: string) => groups.flatMap((g) => g.tabs).find((t) => t.path === path);
  async function loadLarge(path: string) {
    const t0 = liveTab(path);
    if (!t0?.large || largeLoads.has(path)) return;
    const ctl = new AbortController();
    largeLoads.set(path, ctl);
    t0.large = { size: t0.large.size, phase: 'loading', loaded: 0 };
    try {
      const got = await streamTextFile(path, {
        signal: ctl.signal,
        onProgress: (p) => { const t = liveTab(path); if (t?.large) t.large.loaded = p.loaded; },
      });
      const t = liveTab(path);
      if (!t?.large) return;
      if (got.size <= largeFileLimitBytes()) {
        // Within the limit: an ordinary editable tab, as if /api/file had
        // answered. The string is built once here and nowhere earlier.
        const text = got.doc.sliceString(0, got.doc.length, got.eol);
        t.kind = kindOf(t.name);
        t.content = text;
        t.savedContent = text;
        t.mtimeMs = got.mtimeMs;
        t.large = undefined;
      } else {
        largeDocs.set(path, got.doc);
        t.mtimeMs = got.mtimeMs;
        t.ro = true;
        t.large = { size: got.size, phase: 'open', loaded: got.size };
      }
    } catch (err) {
      const t = liveTab(path);
      if (!t?.large) return;
      if (err instanceof BinaryFileError) { t.large = undefined; t.binary = true; }
      else if (ctl.signal.aborted) t.large = { size: t.large.size, phase: 'prompt', loaded: 0 };
      else t.large = { size: t.large.size, phase: 'failed', loaded: 0, error: err instanceof Error ? err.message : String(err) };
    } finally {
      largeLoads.delete(path);
    }
  }
  function cancelLarge(path: string) {
    largeLoads.get(path)?.abort();
  }
  function dropLarge(path: string) {
    // The same file may still be open in another group.
    if (groups.some((g) => g.tabs.some((t) => t.path === path))) return;
    largeLoads.get(path)?.abort();
    largeDocs.delete(path);
  }

  // Preferences: Open Settings. One tab, like VS Code; the editor holds no
  // state worth persisting beyond being open, so its key is fixed.
  const SETTINGS_TAB = 'gmd-settings:';
  let settingsQuery = $state('');
  function openSettings(query = '') {
    settingsQuery = query;
    for (const g of groups) {
      if (g.tabs.some((t) => t.path === SETTINGS_TAB)) {
        activeGroupId = g.id;
        g.activePath = SETTINGS_TAB;
        return;
      }
    }
    const tab: Tab = { path: SETTINGS_TAB, name: 'Settings', kind: 'settings', pinned: true, content: '', savedContent: '', mtimeMs: 0 };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    home.tabs.push(tab);
    home.activePath = tab.path;
    activeGroupId = home.id;
  }

  // Preferences: Open Keyboard Shortcuts. One tab, like Settings.
  const KEYBINDINGS_TAB = 'gmd-keybindings:';
  function openKeybindings() {
    for (const g of groups) {
      if (g.tabs.some((t) => t.path === KEYBINDINGS_TAB)) {
        activeGroupId = g.id;
        g.activePath = KEYBINDINGS_TAB;
        return;
      }
    }
    const tab: Tab = { path: KEYBINDINGS_TAB, name: 'Keyboard Shortcuts', kind: 'keybindings', pinned: true, content: '', savedContent: '', mtimeMs: 0 };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    home.tabs.push(tab);
    home.activePath = tab.path;
    activeGroupId = home.id;
  }

  // Exercises home: one tab listing every exercise on this server.
  const EXERCISES_TAB = 'gmd-exercises:';
  // The active file's exercise, else the workspace's when it is in one.
  function copyCurrentExerciseLink() {
    const file = activeTab && !activeTab.path.includes(':') ? activeTab.path : null;
    const at = (file && exerciseDirFor(file)) ?? exerciseDirFor(folder || '.') ?? file ?? (folder || '.');
    void copyExerciseLink(at);
  }
  // Closing the home drops its page from the address, or a reload would open it again.
  let hadHome = false;
  $effect(() => {
    const has = groups.some((g) => g.tabs.some((t) => t.kind === 'exercises'));
    if (hadHome && !has && pageOfHash(location.hash)) history.replaceState(history.state?.gmdHome ? null : history.state, '', `${location.pathname}${location.search}`);
    hadHome = has;
  });
  function revealCurrentExercise(where: 'list' | 'map' = 'list') {
    // Only the active tab counts: the open folder would name an exercise the reader is not looking at.
    const dir = activeTab?.path ? exerciseDirFor(activeTab.path) : null;
    if (!dir) { toastInfo('The active tab is not part of an exercise. Open one of its files first.', { key: 'reveal' }); return; }
    if (where === 'map') { showOnMap(dir); return; }
    void revealItem('exercise', dir);
    openExercisesHome();
  }
  // The exercise whose last check was a miss: its green button reads "Check again".
  let missedDir = $state<string | null>(null);
  function showOnMap(exercise: string) {
    goMap({ item: exercise });
    openExercisesHome();
  }
  const activeExerciseDir = $derived(
    teach.settings['exercises.enabled'] && activeTab && !activeTab.path.includes(':') ? exerciseDirOf(activeTab.path) : null,
  );
  // Work done on another computer is not merged over text that is unsaved here.
  const unsavedExerciseFiles = $derived(!fleet.enabled ? [] : [...new Set(groups.flatMap((g) => g.tabs.filter(isDirty).map((t) => t.path)))]
    .filter((p) => /(^|\/)teaching-exercises\/[^/]+\/[^/]+\//.test(p)));
  $effect(() => {
    const paths = unsavedExerciseFiles;
    reportUnsaved(paths);
    if (!paths.length) return;
    const again = setInterval(() => reportUnsaved(paths), 31_000);
    return () => clearInterval(again);
  });
  // Working on and Looking at show in one place: the Exercises tab, else the left
  // panel, else beside the breadcrumbs of an exercise file. A project file shows neither.
  const homeShown = $derived(groups.some((g) => g.activePath === EXERCISES_TAB));
  const placeInCrumbs = $derived(!!activeExerciseDir && !homeShown && !(layout.showLeft && sideView === 'exercises'));
  function openExercisesHome() {
    const found = groups.find((g) => g.tabs.some((t) => t.path === EXERCISES_TAB));
    const g = found ?? (groups.includes(activeGroup) ? activeGroup : groups[0]);
    if (!found) g.tabs.push({ path: EXERCISES_TAB, name: 'Exercises', kind: 'exercises', pinned: true, content: '', savedContent: '', mtimeMs: 0 });
    g.activePath = EXERCISES_TAB;
    activeGroupId = g.id;
  }
  $effect(() => followHistory(openExercisesHome));
  // What is in front is the current place, and one Back step. The saved tabs come first:
  // until they are back, the address says more than the active tab.
  let tabsBack = $state(false);
  void sessionReady.then(() => { tabsBack = true; });
  let frontWas: 'home' | 'exercise' | null = null;
  // Follows the exercise in front and the active session, not its queue: adding to the queue opens nothing.
  $effect(() => {
    const dir = activeExerciseDir;
    if (tabsBack && dir && focus.active) untrack(() => openedInSession(dir));
  });
  $effect(() => {
    const dir = activeExerciseDir, isHome = activeTab?.kind === 'exercises';
    if (!tabsBack || !teach.settings['exercises.enabled']) return;
    untrack(() => {
      if (dir) {
        setOpenExercise(dir);
        if (frontWas) enterExercise(dir, frontWas === 'home');
        else if (!history.state?.gmdExercise && !pageOfHash(location.hash)) history.replaceState({ gmdExercise: dir }, '');
        frontWas = 'exercise';
      } else if (isHome) {
        if (frontWas === 'exercise') enterHome(place.at);
        frontWas = 'home';
      }
    });
  });
  // A deleted exercise takes its tabs with it. An unsaved one stays, unless
  // this window is where the delete was confirmed.
  function closeTabsUnder(dirs: string[], force: boolean) {
    for (const g of [...groups]) for (const t of [...g.tabs]) {
      if (dirs.some((d) => t.path.startsWith(`${d}/`)) && (force || !isDirty(t))) closeTab(g, t.path, true);
    }
  }
  $effect(() => {
    const on = (e: Event) => closeTabsUnder((e as CustomEvent).detail?.deleted ?? [], false);
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });
  // ?view=exercises opens it, after the saved tabs are back so it joins them.
  let homeLinked = false;
  $effect(() => {
    if (homeLinked || !teach.settings['exercises.enabled']) return;
    homeLinked = true;
    registerCommands(EXERCISE_COMMANDS);
    void sessionReady.then(() => {
      const q = new URLSearchParams(location.search);
      // A cold #skill=, #roadmap= or #view=<page> link lands on the home, which picks the page.
      // #view= stays in the address, so on a reload with the home already open it does nothing.
      if (q.get('view') !== 'exercises') {
        const hasHome = groups.some((g) => g.tabs.some((t) => t.kind === 'exercises'));
        // A reload keeps the tab the reader was in, whatever page the home left in the address.
        const reloaded = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload';
        const deep = /[#&](skill|roadmap|item|at|set)=|^#focus=/.test(location.hash);
        if (pageOfHash(location.hash) && (!hasHome || (deep && !reloaded))) openExercisesHome();
        return;
      }
      q.delete('view');
      history.replaceState(history.state, '', `${location.pathname}${q.size ? `?${q}` : ''}${location.hash}`);
      openExercisesHome();
    });
  });

  // The two settings.json files the Settings tab writes, opened as text. The
  // server names the path (creating `{}` if missing); the user file sits
  // outside the workspace and opens by its absolute path.
  async function openSettingsJson(scope: 'user' | 'workspace') {
    try {
      const r = await fetch('/api/settings/file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace: currentWorkspace(), scope }),
      });
      const d = await r.json();
      if (!r.ok) { window.alert(`Cannot open settings: ${d.error ?? `HTTP ${r.status}`}`); return; }
      if (d.created) window.dispatchEvent(new CustomEvent('gmd:refresh-explorer'));
      await openFile(d.path, { pinned: true });
    } catch (e) {
      window.alert(`Cannot open settings: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A commit picked elsewhere is handed to the graph as a request. An open
  // graph goes there itself, so the rows it has loaded stay loaded.
  function openCommit(repo: string, sha: string) {
    openGraph(repo);
    for (const g of groups) {
      const t = g.tabs.find((x) => x.path === `gmd-graph:${repo}`);
      if (!t?.graph) continue;
      t.graph = { repo, goTo: sha };
      return;
    }
  }

  function openGraph(repo: string) {
    const key = `gmd-graph:${repo}`;
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === key);
      if (existing) {
        activeGroupId = g.id;
        g.activePath = key;
        return;
      }
    }
    const tab: Tab = {
      path: key,
      name: repo ? `Git Graph: ${baseName(repo)}` : 'Git Graph',
      kind: 'graph',
      // Pinned on purpose: the graph is a place you work from, and every diff
      // opened out of it would otherwise recycle the preview slot it sits in
      // and close the graph behind you.
      pinned: true,
      content: '',
      savedContent: '',
      mtimeMs: 0,
      graph: { repo },
    };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (previewIdx >= 0) home.tabs[previewIdx] = tab;
    else home.tabs.push(tab);
    home.activePath = key;
    activeGroupId = home.id;
  }

  // Conflict resolution gets its own kind rather than a third diff mode: the
  // file exists in four versions at once here (base, current, incoming and the
  // working copy being written), which is more than a two-sided diff can say.
  function openMerge(repo: string, filePath: string) {
    const key = `gmd-merge:${repo}:${filePath}`;
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === key);
      if (existing) {
        activeGroupId = g.id;
        g.activePath = key;
        return;
      }
    }
    const tab: Tab = {
      path: key,
      name: `${baseName(filePath)} (merge)`,
      kind: 'merge',
      pinned: false,
      content: '',
      savedContent: '',
      mtimeMs: 0,
      merge: { repo, path: filePath },
    };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (previewIdx >= 0) home.tabs[previewIdx] = tab;
    else home.tabs.push(tab);
    home.activePath = key;
    activeGroupId = home.id;
  }

  // Compare two inputs. Unlike openDiff there is no repo and no index: the
  // server shells `git diff --no-index`, so the hunks arrive in the shape
  // DiffTab already renders.
  function openCompare(cmp: NonNullable<Tab['cmp']>) {
    const key = `gmd-cmp:${cmp.leftPath ?? cmp.leftLabel}:${cmp.rightPath ?? cmp.rightTab ?? cmp.rightLabel}`;
    for (const g of groups) {
      const existing = g.tabs.find((t) => t.path === key);
      if (existing) {
        // Every pasted compare shares one key, so refresh the payload — the
        // same tab pointed at newly pasted text must show the new text.
        existing.cmp = cmp;
        activeGroupId = g.id;
        g.activePath = key;
        return;
      }
    }
    const tab: Tab = {
      path: key,
      name: `${cmp.leftPath ? baseName(cmp.leftPath) : cmp.leftLabel} ↔ ${cmp.rightLabel}`,
      kind: 'diff',
      pinned: false,
      content: '',
      savedContent: '',
      mtimeMs: 0,
      cmp,
    };
    const home = groups.includes(activeGroup) ? activeGroup : groups[0];
    const previewIdx = previewIdxIn(home, tab.kind);
    if (previewIdx >= 0) home.tabs[previewIdx] = tab;
    else home.tabs.push(tab);
    home.activePath = key;
    activeGroupId = home.id;
  }

  // Two files from the explorer: the one selected for compare (or picked
  // first) on the left, read-only; the clicked one on the right, editable.
  function compareFiles(left: string, right: string) {
    openCompare({ leftPath: left, leftLabel: relPath(left), rightPath: right, rightLabel: relPath(right) });
  }

  // The parent of a repository's first commit. A diff of that commit has it as
  // the old side, and nothing has ever existed there.
  const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

  // The palette twin of the ref buttons in a diff's header: the same refs,
  // reached from the keyboard instead of the mouse.
  //
  // 'this commit' is the NEW side. A commit's own diff is drawn against its
  // parent, so the old side is the state before the change — where a file the
  // commit added does not exist at all, and git rightly says so. The commit
  // being read is the one the reader means.
  function openActiveDiffAt(which: 'this' | 'base') {
    const t = activeTab;
    if (!t || t.kind !== 'diff' || !t.git || !t.git.repo || !t.git.path || t.git.untracked) return;
    const g = t.git;
    const ref = which === 'this' ? g.to || g.base || 'HEAD' : g.base ?? '';
    if (!ref || ref === EMPTY_TREE) return;
    const label =
      ref === g.to ? g.toLabel || ref.slice(0, 7)
      : ref === g.base ? g.baseLabel || ref.slice(0, 7)
      : 'HEAD';
    void openFileAtRef(g.repo, g.path, ref, label);
  }

  // Not a ref at all: the file on disk, editable, with its history and its
  // grammar — the same thing the explorer opens.
  // VS Code's Copy Path / Copy Relative Path: the relative form is from the
  // workspace folder (?folder=) when the file sits inside it.
  async function copyActivePath(relative: boolean) {
    const t = activeTab;
    if (!t || t.untitled || !['code', 'md', 'media'].includes(t.kind)) return;
    let text: string;
    if (!relative) {
      text = toAbsPath(t.path);
    } else {
      const ws = folder.replace(/\/+$/, '');
      text = ws && t.path.startsWith(ws + '/') ? t.path.slice(ws.length + 1) : t.path;
    }
    await toClipboard(text);
  }

  // The deep link openFromUrl reads. Only folder and file are carried: an
  // auth token in the address bar is already a cookie in this browser, and a
  // copied link should not hand it to whoever the link is pasted to.
  async function copyActiveLink() {
    const t = activeTab;
    if (!t || t.untitled || !['code', 'md', 'media'].includes(t.kind)) return;
    const ws = folder.replace(/\/+$/, '');
    const rel = ws && t.path.startsWith(ws + '/') ? t.path.slice(ws.length + 1) : t.path;
    const q = new URLSearchParams();
    if (ws && rel !== t.path) q.set('folder', ws);
    q.set('file', rel);
    await toClipboard(`${location.origin}${location.pathname}?${q}`);
  }

  function openActiveDiffFile() {
    const t = activeTab;
    if (!t || t.kind !== 'diff' || !t.git || !t.git.path) return;
    openRepoFile(t.git.repo, t.git.path);
  }

  // The left side of a compare is whatever real file is on screen. A diff tab
  // and an unsaved buffer have no path to hand to git.
  function compareSource(): Tab | null {
    const t = activeTab;
    if (!t || t.binary || (t.kind !== 'md' && t.kind !== 'code')) return null;
    return t;
  }

  // Build a compare against whatever is on screen. An unsaved buffer has no
  // path to hand git, so it rides along as text — and it takes the RIGHT
  // column, because that is the editable side in every other diff the app
  // shows: the thing being measured against goes on the left, read-only.
  function compareAgainst(t: Tab, other: { path?: string; text?: string; label: string }): NonNullable<Tab['cmp']> {
    if (!t.untitled) {
      return { leftPath: t.path, leftLabel: baseName(t.path), rightPath: other.path, rightText: other.text, rightLabel: other.label };
    }
    return { leftPath: other.path, leftText: other.text, leftLabel: other.label, rightText: t.content, rightLabel: t.name, rightTab: t.path };
  }

  // A scratch column has no file to save to, so the diff hands its edits back
  // here instead — into the compare payload, and into the unsaved tab that owns
  // the buffer, so switching away from the diff does not lose the work.
  function applyScratch(tab: Tab, text: string) {
    if (!tab.cmp) return;
    tab.cmp.rightText = text;
    const owner = tab.cmp.rightTab;
    if (!owner) return;
    for (const g of groups) {
      const o = g.tabs.find((t) => t.path === owner);
      if (o) o.content = text;
    }
  }

  let pasteCompare = $state(false);
  let pasteText = $state('');

  async function compareWithClipboard() {
    const t = compareSource();
    if (!t) return;
    // readText() needs a secure context, and this app is routinely served over
    // plain http on a LAN — so the API being missing or rejecting is the
    // ordinary case here, not the exceptional one.
    try {
      const text = await navigator.clipboard?.readText();
      if (typeof text === 'string' && text.length) {
        openCompare(compareAgainst(t, { text, label: 'clipboard' }));
        return;
      }
    } catch { /* fall through to the armed paste bar */ }
    pasteText = '';
    pasteCompare = true;
  }

  // Arming beats prompting: the bar focuses a catcher, and the first paste it
  // sees opens the diff. No modal, no Compare click, no round-trip.
  function pasteCapture(text: string) {
    const t = compareSource();
    pasteCompare = false;
    pasteText = '';
    if (t && text) openCompare(compareAgainst(t, { text, label: 'clipboard' }));
  }

  function cancelPasteCompare() {
    pasteCompare = false;
    pasteText = '';
  }

  function onPasteEvent(e: ClipboardEvent) {
    // Read the event's own payload rather than the field: this fires before
    // the textarea sees the text, so nothing can be mangled on the way in.
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!text) return;
    e.preventDefault();
    pasteCapture(text);
  }

  function onPasteInput(e: Event) {
    // Touch "Paste" menus land as an input event with no paste event ahead of
    // it; inputType is what separates that from someone typing.
    const v = (e.target as HTMLTextAreaElement).value;
    if ((e as InputEvent).inputType === 'insertFromPaste' && v) pasteCapture(v);
  }

  let saveAs = $state<{ tab: Tab } | null>(null);

  // File → language associations from settings.json. Re-read when the window
  // regains focus, so an edit made in another editor applies without a reload.
  $effect(() => {
    void loadLangAssociations();
    const again = () => void loadLangAssociations(true);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  });

  async function saveTab(tab: Tab) {
    if (tab.binary || tab.error) return;
    // Only the kinds that own a text buffer can be written back. A diff, merge
    // or graph tab carries a real file path but an empty `content`, so Mod+S on
    // one used to PUT an empty body over the very file it was showing. Those
    // views own their own writeback where they have one.
    if (tab.kind !== 'code' && tab.kind !== 'md') return;
    // A snapshot of a commit is not a checkout: there is no working-tree file
    // this buffer belongs to, and Save As is the wrong offer for one.
    if (tab.ro || tab.scratch) return;
    if (tab.untitled) { saveAs = { tab }; return; }
    if (tab.kind === 'code') await runBeforeSave(tab.path);
    // The text actually sent. Typing goes on while the request is in flight,
    // and marking `tab.content` as saved afterwards would call those keystrokes
    // saved when the file on disk never got them.
    let sent = tab.content;
    const put = (baseMtimeMs: number) => {
      sent = tab.content;
      return fetch('/api/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.path, content: sent, baseMtimeMs }),
      });
    };

    // A save that fails silently is worse than one that fails loudly: the tab
    // keeps its dirty mark, the user reads that as rendering lag, and the edit
    // is gone the next time the file is read. Every exit below reports.
    const failed = async (r: Response) => {
      const d = await r.json().catch(() => ({}));
      window.alert(`Could not save ${tab.name}: ${d.error ?? `HTTP ${r.status}`}`);
    };

    const saving = [tab.path];
    savingPaths.add(tab.path);
    try {
      let res = await put(tab.mtimeMs);
      let data: any = res.status === 409 ? await res.json() : null;
      // Moved, not changed: the same text goes to the new place. Asked before the
      // overwrite question, whose OK would write to the old one again.
      for (let hop = 0; data?.movedTo; hop++) {
        const from = tab.path;
        if (hop > 2 || !repointTab(tab, data.movedTo)) {
          if (isDirty(tab)) window.alert(`Could not save ${tab.name}: its exercise moved to ${data.movedTo}, and that file is open in another tab with unsaved changes. Save or close that tab first. Your text is still in this one (${from}).`);
          return;
        }
        saving.push(tab.path);
        savingPaths.add(tab.path);
        res = await put(tab.mtimeMs);
        data = res.status === 409 ? await res.json() : null;
      }
      if (res.ok) {
        if (/(^|\/)settings\.json$/.test(tab.path)) {
          void loadLangAssociations(true);
          window.dispatchEvent(new CustomEvent('gmd:settings-changed'));
        }
        data = await res.json();
        tab.mtimeMs = data.mtimeMs;
        tab.savedContent = sent;
        tab.stale = false;
        tab.restoreFailed = undefined;
        window.dispatchEvent(new CustomEvent('gmd:saved', { detail: { path: tab.path } }));
        return;
      }
      if (res.status !== 409) return await failed(res);
      if (window.confirm('File changed on disk since you opened it. Overwrite disk version?')) {
        const res2 = await put(data.mtimeMs);
        if (!res2.ok) return await failed(res2);
        const d2 = await res2.json();
        tab.mtimeMs = d2.mtimeMs;
        tab.savedContent = sent;
        tab.stale = false;
        tab.restoreFailed = undefined;
        window.dispatchEvent(new CustomEvent('gmd:saved', { detail: { path: tab.path } }));
      } else {
        // Keep the edits. Cancel used to swap the disk version into the
        // buffer, which threw away everything unsaved with no way back; the
        // stale bar offers that same reload as a choice instead.
        tab.stale = true;
      }
    } catch (e) {
      // A dropped connection lands here — otherwise an unhandled rejection and
      // no sign anywhere that the file is still unsaved.
      window.alert(`Could not save ${tab.name}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      for (const p of saving) savingPaths.delete(p);
    }
  }

  // Check solution reads the disk, so an exercise's unsaved edits are written
  // before the grader runs. Returns the names still unsaved afterwards, and the
  // exercise's folder, which is a new one when a save found that it had moved.
  async function saveExercise(dir: string): Promise<{ unsaved: string[]; dir: string }> {
    const mine = groups.flatMap((g) => g.tabs).filter((t) => t.path.startsWith(`${dir}/`));
    for (const t of mine) if (isDirty(t)) await saveTab(t);
    const moved = mine.find((t) => !t.path.startsWith(`${dir}/`));
    return { unsaved: mine.filter(isDirty).map((t) => t.name), dir: (moved && exerciseDirOf(moved.path)) ?? dir };
  }

  // Save As landed: the untitled buffer becomes a real file tab in place.
  async function saveAsCommit(relPath: string) {
    const tab = saveAs?.tab;
    saveAs = null;
    if (!tab) return;
    const res = await fetch('/api/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: relPath, content: tab.content, createDirs: true }),
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      window.alert(`Save failed: ${d.error ?? `HTTP ${res.status}`}`);
      return;
    }
    const data = await res.json();
    const oldPath = tab.path;
    tab.path = relPath;
    // The synthetic `untitled:` key just became a real path; carry the tab's
    // wrap and scroll across so it does not visibly reset on being named.
    renameTabView(oldPath, relPath);
    renameHistory(oldPath, relPath);
    tab.name = baseName(relPath);
    // The new name decides the language now. A detected one is dropped, and a
    // pin survives only when the name maps to no language (`notes` pinned to
    // Shell stays Shell; `run.py` pinned to Shell becomes Python).
    const st = tabViewOf(relPath);
    if (st && (st.autoLang !== undefined || st.lang !== undefined)) {
      patchTabView(relPath, { autoLang: undefined, lang: describeFor(relPath) ? undefined : st.lang });
    }
    tab.kind = kindOf(tab.name);
    tab.untitled = false;
    tab.savedContent = tab.content;
    tab.mtimeMs = data.mtimeMs;
    for (const g of groups) if (g.activePath === oldPath) g.activePath = relPath;
    renameInMru(oldPath, relPath);
    window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
  }

  // Alt/Opt+N — blank buffer, VS Code's untitled model. Pinned from birth: a
  // preview-slot untitled tab would be silently replaced by the next open.
  // Save As pre-fill for an untitled buffer: its name plus the extension of
  // the language it shows, resolved in the editor's order (pin, shebang, last
  // detection). Plain text keeps the bare name.
  function saveAsName(tab: Tab): string {
    if (!tab.untitled) return tab.name;
    const lang = pinnedLangFor(tab.path) ?? shebangLang(tab.content.slice(0, 1024)) ?? autoLangFor(tab.path);
    const ext = lang ? extensionFor(lang) : '';
    return ext ? `${tab.name}.${ext}` : tab.name;
  }

  let untitledSeq = 1;
  function newUntitledTab(content = '', lang?: string) {
    const used = new Set(groups.flatMap((g) => g.tabs.map((t) => t.path)));
    let n = untitledSeq;
    while (used.has(`untitled:Untitled-${n}`)) n++;
    untitledSeq = n + 1;
    const tab: Tab = { path: `untitled:Untitled-${n}`, name: `Untitled-${n}`, kind: 'code', pinned: true, content, savedContent: '', mtimeMs: 0, untitled: true };
    // A caller that knows what it is handing over (the dbt preview's CSV) pins
    // the language, so the tab never waits on or loses to content detection.
    if (lang) pinLangFor(tab.path, lang);
    const home = activeGroup;
    home.tabs.push(tab);
    home.activePath = tab.path;
  }

  // `force` skips the per-tab unsaved prompt; only closeTabsBulk passes it,
  // after it has already asked once for the whole batch.
  function closeTab(g: Group, path: string, force = false) {
    const idx = g.tabs.findIndex((t) => t.path === path);
    if (idx < 0) return;
    const tab = g.tabs[idx];
    if (!force && isDirty(tab) && !window.confirm(`${tab.name} has unsaved changes. Close anyway?`)) return;
    g.tabs.splice(idx, 1);
    if (tab.large) dropLarge(path);
    // A closed search editor's unsaved edits go with it. Cleared after the tab
    // unmounts, since its teardown stores them, so a later tab given the same
    // gmd-search:<n> name never shows them again.
    if (tab.kind === 'search') setTimeout(() => { if (!groups.some((x) => x.tabs.some((t) => t.path === path))) patchTabView(path, { edits: undefined }); });
    if (g.activePath === path) g.activePath = successorTab(g, path, idx);
    if (g.mru) g.mru = g.mru.filter((p) => p !== path);
    if (g.tabs.length === 0 && groups.length > 1) removeGroup(g.id);
  }

  // Close All and Close Others, from the palette and the tab menu alike. One
  // confirm names every unsaved file in the batch; Cancel closes nothing, so a
  // bulk close never leaves the strip half-emptied.
  function closeTabsBulk(keep: (g: Group, t: Tab) => boolean) {
    const doomed = groups.flatMap((g) => g.tabs.filter((t) => !keep(g, t)).map((t) => ({ g, t })));
    const dirty = doomed.filter(({ t }) => isDirty(t));
    if (dirty.length) {
      const list = dirty.map(({ t }) => `  ${t.path.includes(':') ? t.name : relPath(t.path)}`).join('\n');
      const head = dirty.length === 1 ? '1 file has unsaved changes:' : `${dirty.length} files have unsaved changes:`;
      if (!window.confirm(`${head}\n\n${list}\n\nClose anyway? Unsaved changes will be lost.`)) return;
    }
    for (const { g, t } of doomed) closeTab(g, t.path, true);
  }

  // Pinned tabs survive every bulk close; only their own Close removes them.
  function closeAllTabs() {
    closeTabsBulk((_g, t) => !!t.sticky);
  }

  function closeTabsToRight(groupId: number, path: string) {
    const g = groups.find((x) => x.id === groupId);
    const at = g ? g.tabs.findIndex((t) => t.path === path) : -1;
    if (!g || at < 0) return;
    const right = new Set(g.tabs.slice(at + 1).map((t) => t.path));
    closeTabsBulk((x, t) => x.id !== groupId || !right.has(t.path) || !!t.sticky);
  }

  // Pinned tabs lead the strip. A stable partition rather than a targeted
  // move: pinning lands a tab at the end of the pinned run, unpinning at the
  // start of the rest, and a drag that crosses the boundary snaps back to its
  // own side, all from the one rule.
  function settleSticky(g: { tabs: Tab[] }) {
    const firstLoose = g.tabs.findIndex((t) => !t.sticky);
    if (firstLoose < 0 || !g.tabs.slice(firstLoose).some((t) => t.sticky)) return;
    g.tabs = [...g.tabs.filter((t) => t.sticky), ...g.tabs.filter((t) => !t.sticky)];
  }

  function setSticky(groupId: number, path: string, on: boolean) {
    const g = groups.find((x) => x.id === groupId);
    const tab = g?.tabs.find((t) => t.path === path);
    if (!g || !tab) return;
    tab.sticky = on || undefined;
    // Pinning a preview keeps it; unpinning leaves it permanent.
    tab.pinned = true;
    settleSticky(g);
  }

  // Keeps exactly one tab across the whole window, not per split group. From
  // the palette that is the active tab; from the tab menu it is the tab that
  // was right-clicked, which becomes active along with its group.
  function closeOtherTabs(keepGroup = activeGroupId, keepPath = activeGroup.activePath) {
    const g = groups.find((x) => x.id === keepGroup);
    if (g && keepPath && g.tabs.some((t) => t.path === keepPath)) {
      activeGroupId = g.id;
      g.activePath = keepPath;
    }
    closeTabsBulk((x, t) => (x.id === keepGroup && t.path === keepPath) || !!t.sticky);
  }

  // A deleted file's tab has nothing left to save back to — drop it without the
  // dirty prompt rather than leave a ghost buffer pointing at nothing.
  function dropTabsUnder(paths: string[]) {
    const hit = (p: string) => paths.some((d) => p === d || p.startsWith(`${d}/`));
    for (const g of [...groups]) {
      for (let i = g.tabs.length - 1; i >= 0; i--) if (hit(g.tabs[i].path)) g.tabs.splice(i, 1);
      if (!g.tabs.some((t) => t.path === g.activePath)) {
        g.activePath = successorTab(g, g.activePath ?? '', g.tabs.length - 1);
      }
      if (g.tabs.length === 0 && groups.length > 1) removeGroup(g.id);
    }
  }

  function removeGroup(id: number) {
    const idx = groups.findIndex((g) => g.id === id);
    if (idx < 0 || groups.length === 1) return;
    groups.splice(idx, 1);
    if (activeGroupId === id) activeGroupId = groups[Math.max(0, idx - 1)].id;
    normalizeSizes();
  }

  // flex-grow sums below 1 leave free space undistributed — keep sizes summing
  // to the group count so splits/collapses never shrink the filled area.
  function normalizeSizes() {
    const total = groups.reduce((s, g) => s + g.size, 0) || 1;
    const scale = groups.length / total;
    for (const g of groups) g.size *= scale;
  }

  // Group splitter: converts pointer delta to flex-size units shared by the pair.
  function startGroupDrag(e: PointerEvent, gi: number) {
    e.preventDefault();
    const container = (e.currentTarget as HTMLElement).parentElement;
    if (!container) return;
    const width = container.getBoundingClientRect().width || 1;
    const total = groups.reduce((s, g) => s + g.size, 0);
    const startX = e.clientX;
    const a = groups[gi - 1].size;
    const b = groups[gi].size;
    const min = total * 0.12;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const onMove = (ev: PointerEvent) => {
      const d = ((ev.clientX - startX) / width) * total;
      const na = clamp(a + d, min, a + b - min);
      groups[gi - 1].size = na;
      groups[gi].size = a + b - na;
    };
    // A drag can also end without a pointerup: the browser cancels it (touch
    // turned into a scroll, a system gesture) or the window loses focus
    // mid-drag. Without these the resize cursor and the no-select body stay
    // stuck and the panel keeps following the pointer.
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  }

  // ---- Tab drag & drop: drop on another group's strip/center to move the tab;
  // drop on the right 40% of a group's editor to split a new group to its right. ----
  // Reactive because the drop caret in the tab strip renders off it.
  let dragSrc = $state<{ groupId: number; path: string } | null>(null);
  let dropTarget = $state<{ groupId: number; zone: 'center' | 'right' } | null>(null);
  // Slot the dragged tab would occupy in the hovered strip, or null when the
  // pointer is over an editor body rather than a strip.
  let dropIndex = $state<number | null>(null);
  // A drag that started in the explorer and carries files. The tab strip and
  // editor body treat it like a tab drag: the same caret, overlay and zones.
  let pathDrag = $state(false);
  const isPathDrag = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes(PATH_DND_MIME);
  function clearDrop() {
    dropTarget = null;
    dropIndex = null;
    pathDrag = false;
  }
  // The drag can end anywhere (back on the tree, outside the window, Escape),
  // and only its source hears dragend. That event bubbles to window.
  $effect(() => {
    const end = () => { if (pathDrag || dropTarget) clearDrop(); };
    window.addEventListener('dragend', end);
    return () => window.removeEventListener('dragend', end);
  });
  // Leaving a strip or editor body for somewhere that does not accept the
  // drop must not leave its overlay behind.
  function handleDragLeave(e: DragEvent, groupId: number) {
    const to = e.relatedTarget as Node | null;
    if (to && (e.currentTarget as HTMLElement).contains(to)) return;
    if (dropTarget?.groupId === groupId) { dropTarget = null; dropIndex = null; }
  }
  // Right-click menu on a tab. x is clamped so the menu never opens past the
  // right edge when the tab sits at the end of a row.
  let tabMenu = $state<{ x: number; y: number; groupId: number; path: string } | null>(null);
  const menuTab = $derived(tabMenu && groups.find((x) => x.id === tabMenu?.groupId)?.tabs.find((t) => t.path === tabMenu?.path));
  function tabMenuAct(act: 'close' | 'others' | 'right' | 'all' | 'pin' | 'unpin' | 'reveal') {
    const m = tabMenu;
    tabMenu = null;
    if (!m) return;
    const g = groups.find((x) => x.id === m.groupId);
    if (act === 'reveal') revealActiveFile(m.path);
    else if (act === 'close') { if (g) closeTab(g, m.path); }
    else if (act === 'others') closeOtherTabs(m.groupId, m.path);
    else if (act === 'right') closeTabsToRight(m.groupId, m.path);
    else if (act === 'pin' || act === 'unpin') setSticky(m.groupId, m.path, act === 'pin');
    else closeAllTabs();
  }

  // Keeps a group's active tab visible when the strip is past its 3-row cap
  // and scrolling inside itself. Nearest-edge, so the strip moves only when
  // the tab is hidden. Re-runs whenever the active path changes: explorer
  // click, quick open, go to definition, a restored session.
  function keepActiveVisible(strip: HTMLElement, _active: string | null) {
    let raf = 0;
    const run = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const el = strip.querySelector<HTMLElement>('.tab.active');
        if (!el) return;
        const s = strip.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        if (r.top < s.top) strip.scrollTop -= s.top - r.top;
        else if (r.bottom > s.bottom) strip.scrollTop += r.bottom - s.bottom;
      });
    };
    run();
    return { update: run, destroy: () => cancelAnimationFrame(raf) };
  }

  function handleDragOver(e: DragEvent, groupId: number, tabstrip: boolean) {
    if (!dragSrc && !isPathDrag(e)) return;
    e.preventDefault();
    if (!dragSrc && !pathDrag) pathDrag = true;
    if (e.dataTransfer) e.dataTransfer.dropEffect = dragSrc ? 'move' : 'copy';
    let zone: 'center' | 'right' = 'center';
    if (tabstrip) {
      // Row-aware once the strip wraps: see dropSlot. Measured here rather
      // than per-tab so one listener covers the whole strip, including the
      // empty space after the last tab of each row.
      const rects = [...(e.currentTarget as HTMLElement).querySelectorAll('.tab')].map((t) => t.getBoundingClientRect());
      const idx = dropSlot(e.clientX, e.clientY, rects);
      if (dropIndex !== idx) dropIndex = idx;
    } else {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      zone = e.clientX - r.left > r.width * 0.6 ? 'right' : 'center';
      if (dropIndex !== null) dropIndex = null;
    }
    if (dropTarget?.groupId !== groupId || dropTarget?.zone !== zone) {
      dropTarget = { groupId, zone };
    }
  }

  function handleDrop(targetId: number, e?: DragEvent) {
    if (!dragSrc && e && isPathDrag(e)) {
      const paths = (e.dataTransfer?.getData(PATH_DND_MIME) ?? '').split('\n').filter(Boolean);
      const zone = dropTarget?.zone ?? 'center';
      const idx = dropIndex;
      clearDrop();
      void openDropped(paths, targetId, zone, idx);
      return;
    }
    const src = dragSrc;
    const zone = dropTarget?.zone ?? 'center';
    const idx = dropIndex;
    dragSrc = null;
    dropTarget = null;
    dropIndex = null;
    if (!src) return;
    const srcGroup = groups.find((g) => g.id === src.groupId);
    if (!srcGroup) return;
    const tabIdx = srcGroup.tabs.findIndex((t) => t.path === src.path);
    if (tabIdx < 0) return;
    const tab = srcGroup.tabs[tabIdx];

    const detach = () => {
      srcGroup.tabs.splice(tabIdx, 1);
      if (srcGroup.activePath === src.path) srcGroup.activePath = successorTab(srcGroup, src.path, tabIdx);
    };

    if (zone === 'right') {
      // Splitting a single-tab group to its own right recreates the same layout.
      if (src.groupId === targetId && srcGroup.tabs.length === 1) return;
      const tIdx = groups.findIndex((g) => g.id === targetId);
      if (tIdx < 0) return;
      detach();
      tab.pinned = true;
      const half = groups[tIdx].size / 2;
      groups[tIdx].size = half;
      groups.splice(tIdx + 1, 0, { id: nextGroupId++, size: half, tabs: [tab], activePath: tab.path });
      activeGroupId = groups[tIdx + 1].id;
      if (srcGroup.tabs.length === 0) removeGroup(srcGroup.id);
      normalizeSizes();
    } else {
      const targetGroup = groups.find((g) => g.id === targetId);
      if (!targetGroup) return;
      if (src.groupId === targetId) {
        // Reordering inside one strip. Dropping on the editor body (no slot)
        // is a no-op rather than a move to nowhere.
        if (idx === null) return;
        // Pulling the tab out first shifts every later slot one to the left.
        const to = idx > tabIdx ? idx - 1 : idx;
        if (to === tabIdx) return;
        // Dragging a tab is a deliberate act: it keeps the tab, as VS Code does.
        tab.pinned = true;
        srcGroup.tabs.splice(tabIdx, 1);
        srcGroup.tabs.splice(to, 0, tab);
        settleSticky(srcGroup);
        srcGroup.activePath = tab.path;
        activeGroupId = targetId;
        return;
      }
      detach();
      tab.pinned = true;
      // Landed on a strip: take that slot. Landed on the body: append.
      const at = idx === null ? targetGroup.tabs.length : Math.min(idx, targetGroup.tabs.length);
      targetGroup.tabs.splice(at, 0, tab);
      settleSticky(targetGroup);
      targetGroup.activePath = tab.path;
      activeGroupId = targetId;
      if (srcGroup.tabs.length === 0) removeGroup(srcGroup.id);
    }
  }

  // Files dragged in from the explorer, as VS Code does it: dropped on an
  // editor they open there as kept tabs; on its right side, in a new group to
  // its right; on a tab strip, at that slot. A file already open elsewhere is
  // moved there like a dragged tab, since one file never has two tabs here.
  async function openDropped(paths: string[], targetId: number, zone: 'center' | 'right', idx: number | null) {
    if (!paths.length) return;
    let ti = groups.findIndex((g) => g.id === targetId);
    if (ti < 0) return;
    if (zone === 'right') {
      // The file already fills this group on its own: a split would show it
      // the same way, one group over.
      const only = groups[ti].tabs;
      if (paths.length === 1 && only.length === 1 && only[0].path === paths[0]) return;
      const half = groups[ti].size / 2;
      groups[ti].size = half;
      groups.splice(ti + 1, 0, { id: nextGroupId++, size: half, tabs: [], activePath: null });
      targetId = groups[ti + 1].id;
      normalizeSizes();
      idx = null;
    }
    let at = idx;
    for (const path of paths) {
      const owner = groups.find((g) => g.tabs.some((t) => t.path === path));
      if (owner) {
        dragSrc = { groupId: owner.id, path };
        dropTarget = { groupId: targetId, zone: 'center' };
        dropIndex = at;
        handleDrop(targetId);
      } else {
        activeGroupId = targetId;
        await openFile(path, { pinned: true });
        const g = groups.find((x) => x.id === targetId);
        const from = g ? g.tabs.findIndex((t) => t.path === path) : -1;
        if (g && at !== null && from >= 0 && from !== at) {
          const [tab] = g.tabs.splice(from, 1);
          g.tabs.splice(Math.min(at, g.tabs.length), 0, tab);
          settleSticky(g);
        }
      }
      const g = groups.find((x) => x.id === targetId);
      if (g?.tabs.some((t) => t.path === path)) {
        g.activePath = path;
        activeGroupId = g.id;
      }
      if (at !== null) at++;
    }
    // A move can empty the split it was meant to fill, if every file failed
    // to land; never leave an empty group behind from a drop.
    const g = groups.find((x) => x.id === targetId);
    if (g && !g.tabs.length && groups.length > 1) removeGroup(g.id);
  }

  // Activity-bar click: switch view, or collapse the sidebar when the current
  // view is clicked again — VS Code's behaviour.
  function pickSide(v: 'explorer' | 'search' | 'compare' | 'exercises') {
    if (layout.showLeft && sideView === v) {
      layout.showLeft = false;
      return;
    }
    layout.showLeft = true;
    sideView = v;
    if (v === 'search') window.dispatchEvent(new CustomEvent('gmd:focus-search'));
  }

  // Explorer context menu → spawn a shell cd'd into that folder. Reveal the
  // panel first so the new tab is visible when it lands.
  // Teaching features (opt-in via settings): load settings, open the events
  // socket, and turn server-pushed effects into confetti or a short shake.
  let shaking = $state(false);
  let bodyEl = $state<HTMLElement | null>(null);
  $effect(() => {
    void loadSettings();
    startEvents();
    const onEffect = (e: Event) => {
      const kind = (e as CustomEvent).detail?.kind;
      if (kind === 'confetti') {
        confetti();
        const won = (e as CustomEvent).detail?.exercise;
        // A pass given in a chat counts for the editor's button too.
        if (won && won === missedDir) missedDir = null;
        // The streak and topic count land with the confetti, whatever tab is open.
        if (won) void loadHome(folder).then(() => { const line = winLine(won) ?? passedAgain(won); if (line) note(line); });
      }
      else if (kind === 'shake') {
        const missed = (e as CustomEvent).detail?.exercise;
        if (missed) missedDir = missed;
        shaking = false;
        requestAnimationFrame(() => { shaking = true; setTimeout(() => { shaking = false; }, 600); });
      }
    };
    // "Start a chat" from the grading dialog: reveal Chat first, so
    // the session lands somewhere visible.
    const onChat = () => showChat();
    window.addEventListener('gmd:effect', onEffect);
    window.addEventListener('gmd:new-chat', onChat);
    return () => {
      window.removeEventListener('gmd:effect', onEffect);
      window.removeEventListener('gmd:new-chat', onChat);
    };
  });

  function newTerminalAt(cwd: string) {
    layout.showBottom = true;
    bottomView = 'terminal';
    window.dispatchEvent(new CustomEvent('gmd:new-terminal', { detail: { cwd } }));
  }

  $effect(() => {
    // Set when the wrap chord is handled, read by the input guard below.
    let wrapChordAt = 0;
    // Where the last pointer press landed; see the Cmd+Up/Down panel nudge below.
    let lastPointerInPanel = false;
    const onKey = (e: KeyboardEvent) => {
      // This listener is on window in the CAPTURE phase, so it sees every
      // chord before xterm does — and the bottom panel is a real shell. Ctrl+L
      // clears the screen, Ctrl+B is tmux's prefix, Ctrl+S and Ctrl+G belong to
      // readline, and Alt+key is Meta. Swallowing those to toggle a sidebar is
      // what makes an embedded terminal feel broken, so while the shell has
      // focus only the chords it has no claim on stay ours: the
      // Shift-augmented ones, and the two that act on the panel itself.
      // Cmd on macOS is the exception: no shell ever receives it, so a Cmd
      // chord left to the terminal goes to the browser instead (Cmd+G opens
      // Firefox's find bar). Every Cmd chord stays ours; the ones no branch
      // below handles, like Cmd+C and Cmd+V, are untouched and still copy
      // and paste.
      if (e.key === 'Escape' && (tabMenu || rwMenu)) {
        e.preventDefault();
        tabMenu = null;
        rwMenu = null;
        return;
      }
      const inShell = !!(e.target as HTMLElement | null)?.closest?.('.xterm');
      const workbenchClaim =
        (e.metaKey && !e.ctrlKey && !e.altKey) ||
        ((e.metaKey || e.ctrlKey) &&
          (e.shiftKey || e.code === 'Digit1' || e.code === 'Digit5' || e.code === 'ArrowUp' || e.code === 'ArrowDown'));
      if (inShell && !workbenchClaim) return;
      // The Keyboard Shortcuts tab is recording: every key is its input.
      if (isRecording()) return;
      // Which command the key selects comes from the merged shortcut list
      // (defaults, then gh-md-editor.keybindings); the runners are registered
      // below. A bare Cmd/Ctrl+G must stay caught: left alone it reaches
      // Firefox, which opens its find bar.
      const t = e.target as HTMLElement | null;
      const ctx = {
        ...domContext(t),
        // A click on something that cannot take focus (a Preview grid cell,
        // the lineage canvas background) leaves focus on <body>, so the key
        // target alone misses the panel; fall back to where the last click landed.
        panelFocus: !!t?.closest?.('.bottompanel') || ((t === document.body || !t) && lastPointerInPanel),
        searchEditorActive: activeTab?.kind === 'search',
      };
      const res = resolveKey(e, ctx);
      if (res.kind === 'pending') { e.preventDefault(); e.stopPropagation(); return; }
      if (res.kind !== 'rule' || !hasRunner(res.rule.command)) return;
      // A peek's editor may show another file than the active tab; it saves
      // that file itself (lib/lsp/peek.ts). The search editor saves its
      // edited lines into their files itself.
      if (res.rule.command === 'workbench.action.files.save' && t?.closest?.('.cm-peekCode, .se-body')) return;
      e.preventDefault();
      // Word wrap: on macOS Option+Z IS a character (`Ω`), so CodeMirror finds
      // no binding and lets the insertion through; stopPropagation keeps the
      // editors' identical DOM-level handlers from toggling the tab straight back.
      if (res.rule.command === 'editor.action.toggleWordWrap') { e.stopPropagation(); wrapChordAt = Date.now(); }
      runCommand(res.rule.command, res.rule.args);
    };
    // Belt and braces for the macOS Option+Z character described above:
    // cancelling the keydown should already stop the insertion, but if a browser
    // ever delivers it anyway the character arrives here and gets dropped
    // instead of landing in whatever was editable. Time-boxed to the chord so
    // typing Ω on purpose still works.
    const onBeforeInput = (e: Event) => {
      const data = (e as InputEvent).data;
      if (data && /^[ΩΩ]$/.test(data) && Date.now() - wrapChordAt < 250) e.preventDefault();
    };
    // Leave guard, on unless window.confirmBeforeClose is "never". Also the
    // last chance to flush the session snapshot (the autosave is debounced).
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      saveSessionNow();
      if (setting<string>('window.confirmBeforeClose') === 'never') return;
      e.preventDefault();
      e.returnValue = '';
    };
    const onPointerDown = (e: PointerEvent) => { lastPointerInPanel = !!(e.target as HTMLElement | null)?.closest?.('.bottompanel'); };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('beforeinput', onBeforeInput, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    void loadVersion();
    // A peek editing a file whose tab is open writes into that tab's buffer,
    // and its Mod+S is that tab's save.
    const textTab = (path: string) => {
      for (const g of groups) {
        const t = g.tabs.find((x) => x.path === path);
        if (t && (t.kind === 'code' || t.kind === 'md') && !t.ro && !t.scratch && !t.binary && !t.error && !t.untitled) return t;
      }
      return null;
    };
    const dropShareHost = setShareHost({
      content: (path) => textTab(path)?.content ?? null,
      setContent: (path, text) => {
        const t = textTab(path);
        if (!t) return false;
        t.content = text;
        return true;
      },
      save: (path) => {
        const t = textTab(path);
        if (!t) return false;
        void saveTab(t).then(() => window.dispatchEvent(new CustomEvent('gmd:git-refresh')));
        return true;
      },
      dirty: (path) => {
        const t = textTab(path);
        return !!t && isDirty(t);
      },
      saveAndWait: async (path) => {
        const t = textTab(path);
        if (!t) return false;
        await saveTab(t);
        return !isDirty(t);
      },
      syncFromDisk: async (path, edit) => {
        const t = textTab(path);
        if (!t) return false;
        const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`).catch(() => null);
        const data = await res?.json().catch(() => null);
        if (!res?.ok || !data || data.binary || typeof data.content !== 'string') return false;
        // Dirty is judged after the read, so keystrokes typed while it was
        // in flight are kept.
        if (isDirty(t)) t.content = edit ? edit(t.content) : t.content;
        else t.content = data.content;
        t.savedContent = data.content;
        t.mtimeMs = data.mtimeMs ?? t.mtimeMs;
        t.stale = false;
        return true;
      },
    });
    return () => {
      dropShareHost();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('beforeinput', onBeforeInput, true);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  });
</script>

<div class="app">
  <header class="titlebar">
    <span class="app-name">gh-md-editor</span>
    <span class="root-path" title={title}>{title}</span>
    <!-- Command centre: opens the modal, the way VS Code's title-bar box does.
         Not an input itself — typing happens in the modal. -->
    <button
      type="button"
      class="cmd-center"
      title={`Go to file${kbSuffix('workbench.action.quickOpen')}: type > for commands`}
      onclick={() => qoShow('')}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.5" stroke="currentColor" /><path d="M10.5 10.5 14 14" stroke="currentColor" /></svg>
      <span class="cmd-center-label">{folder ? baseName(folder) : 'Search'}</span>
    </button>
    {#if teach.settings['exercises.enabled']}
      <TimerBar {folder} exerciseDir={activeExerciseDir} inHome={activeTab?.kind === 'exercises'} body={bodyEl} {focusEditor} />
    {/if}
    <div class="layout-toggles">
      <button type="button" class:on={layout.showLeft} title={`Toggle explorer${kbSuffix('workbench.action.toggleSidebarVisibility')}`} aria-pressed={layout.showLeft} onclick={() => { layout.showLeft = !layout.showLeft; }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" /><path d="M6 3v10" stroke="currentColor" />{#if layout.showLeft}<rect x="2.75" y="3.75" width="2.25" height="8.5" fill="currentColor" />{/if}</svg>
      </button>
      <button type="button" class:on={layout.showBottom} title={`Toggle panel${kbSuffix('workbench.action.togglePanel')}`} aria-pressed={layout.showBottom} onclick={() => { layout.showBottom = !layout.showBottom; }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" /><path d="M2 9.5h12" stroke="currentColor" />{#if layout.showBottom}<rect x="2.75" y="10.5" width="10.5" height="2" fill="currentColor" />{/if}</svg>
      </button>
      <button type="button" class:on={layout.showRight} title={`Toggle right panel${kbSuffix('workbench.action.toggleAuxiliaryBar')}`} aria-pressed={layout.showRight} onclick={() => { layout.showRight = !layout.showRight; }}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" stroke="currentColor" /><path d="M10 3v10" stroke="currentColor" />{#if layout.showRight}<rect x="11" y="3.75" width="2.25" height="8.5" fill="currentColor" />{/if}</svg>
      </button>
    </div>
    <!-- Right end of the titlebar, after the toggles their margin-left:auto has
         already pushed over. Click upgrades; the reason a disabled-looking
         badge cannot be clicked lives in its tooltip. -->
    <button
      type="button"
      class="version-badge"
      class:busy={upgradeState === 'running'}
      class:failed={upgradeState === 'failed'}
      disabled={upgradeState === 'running' || !upgradable}
      title={upgradeState === 'idle'
        ? (upgradable ? `gh-md-editor ${serverVersion ?? ''} — click to upgrade and restart` : (upgradeReason ?? ''))
        : upgradeNote}
      onclick={() => void upgradeServer()}
    >
      {#if upgradeState === 'running'}upgrading…{:else}v{serverVersion ?? '…'}{#if upgradeState === 'failed'} !{/if}{/if}
    </button>
  </header>

  <QuickOpen
    open={qoOpen}
    bind:query={qoQuery}
    bind:sel={qoSel}
    items={qoItems}
    term={qoTerm}
    placeholder={qoPlaceholder}
    status={qoStatus}
    onclose={qoClose}
    onpick={qoPickItem}
    oninput={() => void qoSearch()}
  />
  <div class="body" bind:this={bodyEl} class:shake={shaking} class:learn={activeTab?.kind === 'exercises'}>
    <nav class="activitybar">
      <button
        type="button"
        class:on={layout.showLeft && sideView === 'explorer'}
        title={`Explorer${kbSuffix('workbench.action.toggleSidebarVisibility')}`}
        onclick={() => pickSide('explorer')}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 2h4.2l1.3 1.6h7.5v10.4H1.5zm1.3 1.3v9.4h10.9V4.9H6.4L5.1 3.3z" /></svg>
      </button>
      <button
        type="button"
        class:on={layout.showLeft && sideView === 'search'}
        title="Search"
        onclick={() => pickSide('search')}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.7 9.6a4.6 4.6 0 1 0-1.1 1.1l3.4 3.4 1.1-1.1zM3.1 6.7a3.3 3.3 0 1 1 6.6 0 3.3 3.3 0 0 1-6.6 0z" /></svg>
      </button>
      <button
        type="button"
        class:on={layout.showLeft && sideView === 'compare'}
        title="Tree Compare"
        onclick={() => pickSide('compare')}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 4.9a2 2 0 1 0-1.2 0v6.2a2 2 0 1 0 1.2 0zM4 13.8a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6zm0-9.9a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6zm8 7.2V6.9a2.4 2.4 0 0 0-2.4-2.4H8.3l1.3-1.3-.9-.9-2.8 2.8 2.8 2.8.9-.9-1.3-1.3h1.3c.7 0 1.2.5 1.2 1.2v4.2a2 2 0 1 0 1.2 0zm-.6 2.7a.8.8 0 1 1 0-1.6.8.8 0 0 1 0 1.6z"/></svg>
      </button>
      {#if teach.settings['exercises.enabled']}
        <button
          type="button"
          class:on={layout.showLeft && sideView === 'exercises'}
          title="Exercises"
          onclick={() => pickSide('exercises')}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2h12v12H2zm1.3 1.3v9.4h9.4V3.3zm1.9 4.6.9-.9 1.6 1.6 3.4-3.4.9.9-4.3 4.3z" /></svg>
        </button>
      {/if}
    </nav>
    <aside class="sidebar" class:hidden={!layout.showLeft} style="flex-basis: {layout.leftW}px">
      <!-- Both views stay mounted: remounting the explorer would collapse every
           expanded folder, remounting search would drop the result set. -->
      <div class="side-view stack" class:hidden={sideView !== 'explorer'}>
        <!-- Above the tree because it is a jump-off point, not something to
             browse. Collapsed until asked for. -->
        <div class="stack-item recent" class:open={recentOpen}>
          <div class="section-head">
            <button type="button" class="sec-main" onclick={toggleRecent}>
              <span class="sec-chev">{recentOpen ? '▾' : '▸'}</span>
              <span class="sec-title">Recent Workspaces</span>
            </button>
          </div>
          {#if recentOpen}
            <div class="section-body">
              {#if recentWorkspaces.length === 0}
                <div class="recent-empty">Nothing opened yet.</div>
              {:else}
                {#each recentWorkspaces as w (w)}
                  <div class="recent-item">
                    <button
                      type="button"
                      class="recent-row"
                      class:current={w === toAbsPath(folder)}
                      title={w}
                      onclick={(e) => openWorkspaceIn(toWorkspacePath(w), e.metaKey || e.ctrlKey ? 'tab' : e.shiftKey ? 'window' : 'same')}
                      onauxclick={(e) => { if (e.button === 1) { e.preventDefault(); openWorkspaceIn(toWorkspacePath(w), 'tab'); } }}
                      oncontextmenu={(e) => { e.preventDefault(); rwMenu = { x: e.clientX, y: e.clientY, path: w }; }}
                    >
                      <img class="icon" alt="" aria-hidden="true" src={folderIconUrl(wsName(w), false)} />
                      <span class="recent-name">{wsName(w)}</span>
                      {#if wsParent(w)}<span class="recent-dir">{wsParent(w)}</span>{/if}
                    </button>
                    <span class="recent-acts">
                      <button
                        type="button"
                        class="recent-act"
                        title="Open in this window"
                        aria-label="Open in this window"
                        onclick={() => openWorkspaceIn(toWorkspacePath(w), 'same')}
                      ><i class="codicon codicon-newline" aria-hidden="true"></i></button>
                      <button
                        type="button"
                        class="recent-act"
                        title="Open in new window"
                        aria-label="Open in new window"
                        onclick={() => openWorkspaceIn(toWorkspacePath(w), 'window')}
                      ><i class="codicon codicon-copy" aria-hidden="true"></i></button>
                    </span>
                  </div>
                {/each}
              {/if}
            </div>
          {/if}
        </div>
        <div class="stack-item grow">
          <FileTree bind:this={fileTree} onReveal={() => { layout.showLeft = true; sideView = 'explorer'; }} {folder} {rootInfo} activePath={activeGroup.activePath ?? ''} onOpen={openFile} onOpenWorkspace={openWorkspaceIn} onNewTerminal={newTerminalAt} onCompare={compareFiles} onFindInFolder={findInFolder} />
        </div>
        <!-- Outline: collapsed by default, expands into a draggable lower pane. -->
        {#if outlineOpen}
          <div
            class="resizer h"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize outline"
            onpointerdown={(e) => startDrag(e, { outline: true })}
          ></div>
        {/if}
        <div
          class="stack-item outline"
          class:open={outlineOpen}
          style={outlineOpen ? `flex-basis: ${layout.outlineH}px` : ''}
        >
          <div class="section-head">
            <button type="button" class="sec-main" onclick={() => toggleOutline()}>
              <span class="sec-chev">{outlineOpen ? '▾' : '▸'}</span>
              <span class="sec-title">Outline</span>
              {#if outlineOpen && outlineSubject}<span class="sec-sub" title={outlineSubject}>{outlineSubject}</span>{/if}
            </button>
            {#if outlineOpen}
              <button
                type="button"
                class="sec-btn"
                title="Rebuild the outline from the current file contents"
                aria-label="Refresh outline"
                onclick={refreshOutline}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6" /><path d="M13 2.5V5h-2.5" /></svg>
              </button>
              <button
                type="button"
                class="sec-btn"
                title="Collapse or expand all sections"
                aria-label="Collapse all outline sections"
                onclick={() => outlinePanel?.toggleFoldAll()}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3.4 8 7l4-3.6" /><path d="M4 12.6 8 9l4 3.6" /></svg>
              </button>
            {/if}
          </div>
          {#if outlineOpen}
            <div class="section-body">
              <OutlinePanel bind:this={outlinePanel} nodes={outlineNodes} onJump={outlineJump} onSelect={outlineSelect} />
            </div>
          {/if}
        </div>
        {#if rwMenu}
          <!-- Full-viewport scrim, so the menu cannot outlive the gesture. -->
          <div
            class="rw-scrim"
            role="presentation"
            onclick={() => { rwMenu = null; }}
            oncontextmenu={(e) => { e.preventDefault(); rwMenu = null; }}
          ></div>
          <div class="rw-menu" style="left: {rwMenu.x}px; top: {rwMenu.y}px" role="menu">
            <button type="button" role="menuitem" onclick={() => { const p = rwMenu?.path ?? ''; rwMenu = null; openWorkspaceIn(p, 'tab'); }}>Open in New Tab</button>
            <button type="button" role="menuitem" onclick={() => { const p = rwMenu?.path ?? ''; rwMenu = null; openWorkspaceIn(p, 'window'); }}>Open in New Window</button>
            <button type="button" role="menuitem" onclick={() => forgetWorkspace(rwMenu?.path ?? '')}>Remove from list</button>
            <button type="button" role="menuitem" onclick={clearWorkspaces}>Clear all</button>
          </div>
        {/if}
      </div>
      <div class="side-view" class:hidden={sideView !== 'search'}>
        <SearchPanel {folder} {rootInfo} onOpen={(p, line, col) => openFile(p, { pinned: false, line, col })} onOpenSide={(p, line, col) => openFileToSide(p, { line, col })} onOpenEditor={(o) => openSearchEditor(o)} />
      </div>
      <div class="side-view" class:hidden={sideView !== 'compare'}>
        <TreeComparePanel visible={layout.showLeft && sideView === 'compare'} repo={gitBlocked ? '' : gitAnchor} onOpenDiff={openDiff} onOpenFile={openRepoFile} onOpenAtRef={openFileAtRef} onOpenCommit={openCommit} />
      </div>
      {#if teach.settings['exercises.enabled']}
        <div class="side-view" class:hidden={sideView !== 'exercises'}>
          <ExercisesPanel
            ready={sessionReady}
            {folder}
            visible={layout.showLeft && sideView === 'exercises'}
            pageShown={homeShown}
            onShowOnMap={showOnMap}
            activePath={activeTab && !activeTab.path.includes(':') ? activeTab.path : null}
            openPaths={groups.flatMap((g) => g.tabs.map((t) => t.path))}
            onOpen={openFile}
            onHome={openExercisesHome}
            onShow={() => { if (window.innerWidth < 700) layout.showLeft = false; sideView = 'exercises'; }}
            treeProps={{ onReveal: () => { layout.showLeft = true; sideView = 'exercises'; }, rootInfo, onOpenWorkspace: openWorkspaceIn, onNewTerminal: newTerminalAt, onCompare: compareFiles, onFindInFolder: findInFolder }}
          />
        </div>
      {/if}

    </aside>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="resizer v" class:hidden={!layout.showLeft} onpointerdown={(e) => startDrag(e, { left: true })}></div>
    <main class="main">
      <div class="center">
        {#if tabMenu}
          <!-- Same markup, look and dismissal as the recent-workspaces menu. Lives
             here, not in the sidebar, so it still opens with the explorer hidden. -->
          <div
            class="rw-scrim"
            role="presentation"
            onclick={() => { tabMenu = null; }}
            oncontextmenu={(e) => { e.preventDefault(); tabMenu = null; }}
          ></div>
          <div class="rw-menu tab-menu" style="left: {tabMenu.x}px; top: {tabMenu.y}px" role="menu">
            <button type="button" role="menuitem" onclick={() => tabMenuAct('close')}>Close</button>
            <button type="button" role="menuitem" onclick={() => tabMenuAct('others')}>Close Others</button>
            <button type="button" role="menuitem" onclick={() => tabMenuAct('right')}>Close to the Right</button>
            <button type="button" role="menuitem" onclick={() => tabMenuAct('all')}>Close All</button>
            {#if menuTab?.sticky}
              <button type="button" role="menuitem" onclick={() => tabMenuAct('unpin')}>Unpin</button>
            {:else}
              <button type="button" role="menuitem" onclick={() => tabMenuAct('pin')}>Pin</button>
            {/if}
            {#if menuTab && !menuTab.untitled && ['code', 'md', 'media'].includes(menuTab.kind)}
              <button type="button" role="menuitem" onclick={() => tabMenuAct('reveal')}>Reveal in Explorer</button>
            {/if}
          </div>
        {/if}
      <div class="groups">
        {#each groups as g, gi (g.id)}
          {@const at = g.tabs.find((t) => t.path === g.activePath) ?? null}
          {#if gi > 0}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div class="resizer v" onpointerdown={(e) => startGroupDrag(e, gi)}></div>
          {/if}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <section class="group" style="flex: {g.size} 1 0%" onpointerdown={() => { activeGroupId = g.id; }} onfocusin={() => { if (activeGroupId !== g.id) activeGroupId = g.id; }}>
            <div
              class="tabstrip"
              role="tablist"
              tabindex="-1"
              use:keepActiveVisible={g.activePath}
              ondragover={(e) => handleDragOver(e, g.id, true)}
              ondragleave={(e) => handleDragLeave(e, g.id)}
              ondrop={(e) => { e.preventDefault(); handleDrop(g.id, e); }}
            >
              {#each g.tabs as tab, i (tab.path)}
                {@const dir = tabLabels.get(g.id)?.get(tab.path) ?? ''}
                {#if (dragSrc || pathDrag) && dropTarget?.groupId === g.id && dropIndex === i}
                  <span class="tab-caret"></span>
                {/if}
                <div
                  class="tab"
                  class:active={tab.path === g.activePath}
                  class:preview={!tab.pinned}
                  class:sticky={tab.sticky}
                  role="tab"
                  tabindex="0"
                  aria-selected={tab.path === g.activePath}
                  title={tab.path}
                  draggable="true"
                  ondragstart={(e) => { dragSrc = { groupId: g.id, path: tab.path }; e.dataTransfer?.setData(TAB_DND_MIME, tab.path); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'; }}
                  ondragend={() => { dragSrc = null; dropTarget = null; dropIndex = null; }}
                  onclick={() => { g.activePath = tab.path; }}
                  ondblclick={() => { tab.pinned = true; }}
                  onauxclick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(g, tab.path); } }}
                  oncontextmenu={(e) => { e.preventDefault(); tabMenu = { x: Math.min(e.clientX, window.innerWidth - 190), y: e.clientY, groupId: g.id, path: tab.path }; }}
                  onkeydown={(e) => { if (e.key === 'Enter') g.activePath = tab.path; }}
                >
                  <!-- Same icon set as the explorer, keyed on the tab's file name. -->
                  {#if tab.kind === 'graph'}<i class="tab-icon codicon codicon-git-commit" aria-hidden="true"></i>{:else}<img class="tab-icon" alt="" aria-hidden="true" draggable="false" src={fileIconUrl(tab.fileName ?? tab.name)} />{/if}
                  <span class="tab-name">{tab.name}</span>
                  {#if dir}<span class="tab-dir">{dir}</span>{/if}
                  <!-- One fixed slot for both glyphs, so hovering never changes
                       the tab's width and the row never reflows under the pointer. -->
                  {#if tab.sticky}
                    <!-- A pinned tab trades its × for a pin that unpins, as in
                         VS Code; middle click and the menu still close it. -->
                    <button
                      type="button"
                      class="tab-close tab-pin"
                      class:dirty={isDirty(tab)}
                      aria-label="Unpin tab"
                      title="Unpin"
                      onclick={(e) => { e.stopPropagation(); setSticky(g.id, tab.path, false); }}
                      ondblclick={(e) => e.stopPropagation()}
                    ><span class="glyph-x"><svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M10.5 1.5 14.5 5.5 13.8 6.2 13 5.9 10.4 8.5 10.7 11.6 9.9 12.4 7.2 9.7 3.2 13.7 2.3 13.7 2.3 12.8 6.3 8.8 3.6 6.1 4.4 5.3 7.5 5.6 10.1 3 9.8 2.2Z"/></svg></span><span class="glyph-dot">●</span></button>
                  {:else}
                  <button
                    type="button"
                    class="tab-close"
                    class:dirty={isDirty(tab)}
                    aria-label={isDirty(tab) ? 'Close tab (unsaved changes)' : 'Close tab'}
                    onclick={(e) => { e.stopPropagation(); closeTab(g, tab.path); }}
                    ondblclick={(e) => e.stopPropagation()}
                  ><span class="glyph-x"><i class="codicon codicon-close" aria-hidden="true"></i></span><span class="glyph-dot">●</span></button>
                  {/if}
                </div>
              {/each}
              {#if (dragSrc || pathDrag) && dropTarget?.groupId === g.id && dropIndex === g.tabs.length}
                <span class="tab-caret"></span>
              {/if}
              {#if at && dbtModelTab(at) && dbt.state !== 'ready'}
                <div class="tab-actions" title={`dbt is ${dbt.state === 'off' ? 'not running' : dbt.state}: click to open the dbt panel and start it`}>
                  <button type="button" class="tab-action off" aria-disabled="true" title={`Query: needs dbt, which is ${dbt.state === 'off' ? 'not running' : dbt.state}. Click to open the dbt panel and start it`} aria-label="Query model (start dbt first)" onclick={() => showDbt()}>
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2 2h12v12H2V2zm1 1v2.5h10V3H3zm0 3.5V9h4V6.5H3zm5 0V9h5V6.5H8zM3 10v3h4v-3H3zm5 0v3h5v-3H8z"/></svg>
                  </button>
                  <button type="button" class="tab-action off" aria-disabled="true" title={`Compiled SQL: needs dbt, which is ${dbt.state === 'off' ? 'not running' : dbt.state}. Click to open the dbt panel and start it`} aria-label="Show compiled SQL (start dbt first)" onclick={() => showDbt()}>
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M4.7 4.3 5.4 5 2.4 8l3 3-.7.7L1 8l3.7-3.7zm6.6 0L15 8l-3.7 3.7-.7-.7 3-3-3-3 .7-.7zM9.6 2.5l.9.3-4.1 10.7-.9-.3 4.1-10.7z"/></svg>
                  </button>
                  <span class="tab-action-hint">start dbt</span>
                </div>
              {:else if at && dbtModelTab(at)}
                <div class="tab-actions">
                  <button type="button" class="tab-action" title="Query: run this model against the warehouse with a row limit (the selection if there is one)" aria-label="Query model" onclick={(e) => dbtTabAction(e, at.path, 'query')}>
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2 2h12v12H2V2zm1 1v2.5h10V3H3zm0 3.5V9h4V6.5H3zm5 0V9h5V6.5H8zM3 10v3h4v-3H3zm5 0v3h5v-3H8z"/></svg>
                  </button>
                  <button type="button" class="tab-action" title="Compiled SQL: open it in a tab beside the model (follows your unsaved edits). Alt+click: side pane with run-mode controls" aria-label="Show compiled SQL" onclick={(e) => dbtTabAction(e, at.path, 'compiled')}>
                    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M4.7 4.3 5.4 5 2.4 8l3 3-.7.7L1 8l3.7-3.7zm6.6 0L15 8l-3.7 3.7-.7-.7 3-3-3-3 .7-.7zM9.6 2.5l.9.3-4.1 10.7-.9-.3 4.1-10.7z"/></svg>
                  </button>
                </div>
              {/if}
            </div>
            <div class="crumb-row">
            {#if at && !at.error && !at.path.includes(':') && setting<boolean>('breadcrumbs.enabled')}
              <!-- Synthetic tabs (untitled:, diff, compare, merge) key on ':'
                   and have no place on disk to walk into. -->
              {@const exDir = teach.settings['exercises.enabled'] ? exerciseDirOf(at.path) : null}
              {#if exDir}
                <!-- Inside an exercise the path starts near its topic folder. -->
                <Breadcrumbs path={at.path} {folder} base={exerciseCrumbBase(exDir, folder)} arrange={arrangeExercise} onOpen={openFile} onMenu={crumbMenu} />
              {:else}
                <Breadcrumbs path={at.path} {folder} onOpen={openFile} onMenu={crumbMenu} />
              {/if}
            {/if}
            {#if placeInCrumbs && g.id === activeGroupId}<div class="crumb-place"><PlaceBar view="exercise" compact {folder} /></div>{/if}
            {#if at && !at.error && !at.path.includes(':') && setting<boolean>('breadcrumbs.enabled') && teach.settings['exercises.enabled']}
              {@const exDir = exerciseDirOf(at.path)}
              {#if exDir}<HoursLogged path={at.path} exerciseDir={exDir} {folder} />{/if}
            {/if}
            </div>
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              class="content"
              ondragover={(e) => handleDragOver(e, g.id, false)}
              ondragleave={(e) => handleDragLeave(e, g.id)}
              ondrop={(e) => { e.preventDefault(); handleDrop(g.id, e); }}
            >
              {#key g.activePath}
                {#if at}
                  {#if at.stale}
                    <div class="stalebar">
                      <span>This file changed on disk. Your unsaved edits are kept — saving will ask before overwriting.</span>
                      <button type="button" onclick={() => void reloadFromDisk(at)}>Reload from disk</button>
                      <button type="button" onclick={() => { at.stale = false; }}>Dismiss</button>
                    </div>
                  {/if}
                  {#if at.restoreFailed && !at.error}
                    <div class="stalebar">
                      <span>Could not read {at.name} back after reload ({at.restoreFailed}). Showing your unsaved draft; saving writes it to disk.</span>
                      <button type="button" onclick={() => void retryRestore(at)}>Retry</button>
                    </div>
                  {/if}
                  {#if at.error}
                    <div class="placeholder">
                      Cannot open {at.name}: {at.error}
                      {#if at.restoreFailed}<button type="button" onclick={() => void retryRestore(at)}>Retry</button>{/if}
                    </div>
                  {:else if at.kind === 'media'}
                    <MediaTab
                      path={at.path}
                      name={baseName(at.path)}
                      onOpenAsText={/\.svg$/i.test(at.path) ? () => void openMediaAsText(at) : undefined}
                    />
                  {:else if at.large}
                    <LargeFileView
                      path={at.path}
                      name={at.name}
                      size={at.large.size}
                      phase={at.large.phase}
                      loaded={at.large.loaded}
                      error={at.large.error ?? ''}
                      onOpen={() => void loadLarge(at.path)}
                      onCancel={() => cancelLarge(at.path)}
                      onConfigure={() => openSettings('workbench.editorLargeFileConfirmation')}
                    />
                  {:else if at.binary}
                    <div class="placeholder">{at.name} is a binary file.</div>
                  {:else if at.kind === 'diff' && at.cmp}
                    <DiffTab compare={at.cmp} onScratch={(text) => applyScratch(at, text)} viewKey={at.path} />
                  {:else if at.kind === 'diff' && at.git}
                    <DiffTab repo={at.git.repo} path={at.git.path} from={at.git.from ?? ''} staged={at.git.staged} untracked={at.git.untracked} base={at.git.base ?? ''} baseLabel={at.git.baseLabel ?? ''} to={at.git.to ?? ''} toLabel={at.git.toLabel ?? ''} viewKey={at.path} onOpenAtRef={openFileAtRef} onOpenFile={openRepoFile} />
                  {:else if at.kind === 'search' && at.search}
                    <SearchEditorTab
                      search={at.search}
                      {folder}
                      viewKey={at.path}
                      autofocus={focusSearchPath === at.path}
                      onFocused={() => { focusSearchPath = null; }}
                      onChange={(next) => { at.search = next; at.name = searchTabName(next.q); }}
                      onDirty={(d) => { at.edited = d; }}
                      onOpen={(p, line, col) => openFile(p, { pinned: false, line, col })}
                    />
                  {:else if at.kind === 'settings'}
                    <SettingsTab onOpenJson={(scope) => void openSettingsJson(scope)} onOpenKeybindings={openKeybindings} query={settingsQuery} />
                  {:else if at.kind === 'keybindings'}
                    <KeybindingsTab onOpenJson={() => void openSettingsJson('user')} />
                  {:else if at.kind === 'exercises'}
                    {#if teach.settings['exercises.enabled']}
                      <ExercisesHome {folder} dirtyPaths={groups.flatMap((x) => x.tabs.filter(isDirty).map((t) => t.path))} onDeleted={(paths) => closeTabsUnder(paths, true)} onOpenSettings={(q = 'exercises.graderCommand') => openSettings(q)} />
                    {/if}
                  {:else if at.kind === 'graph' && at.graph}
                    <!-- Its stored branch filter is keyed by the workspace folder. -->
                    {#if rootAsked}<GitGraphTab repo={at.graph.repo} root={rootInfo?.root ?? ''} goTo={at.graph.goTo} onGoTo={() => { if (at.graph) at.graph = { repo: at.graph.repo }; }} viewKey={at.path} onOpenDiff={openDiff} onOpenFile={openRepoFile} onOpenAtRef={openFileAtRef} />{/if}
                  {:else if at.kind === 'merge' && at.merge}
                    <MergeTab repo={at.merge.repo} path={at.merge.path} viewKey={at.path} onclose={() => closeTab(g, at.path, true)} />
                  {:else if at.kind === 'md'}
                    <MarkdownTab bind:value={at.content} name={at.name} reveal={at.reveal ?? null} viewKey={at.path} {folder} reading={isTaskFile(at.path)} />
                  {:else if at.scratch}
                    {@const src = compiledSource(at.path) ?? ''}
                    <div class="compiled-tab">
                      <CompiledHeader {src} busy={!!compiledBusy[at.path]} edited={at.content !== at.compiled} onrevert={() => { at.content = at.compiled ?? ''; at.savedContent = at.content; }} onopen={() => void openFile(src, { pinned: true })} />
                      <div class="compiled-body"><CodeTab bind:value={at.content} filename={at.fileName ?? at.name} gitPath="" {folder} reveal={at.reveal ?? null} viewKey={at.path} historyKey={at.path} /></div>
                    </div>
                  {:else}
                    <CodeTab bind:value={at.content} filename={at.fileName ?? at.name} gitPath={at.untitled || at.ro ? '' : at.path} {folder} reveal={at.reveal ?? null} readOnly={!!at.ro} viewKey={at.path} historyKey={at.path} />
                  {/if}
                {:else}
                  <div class="placeholder">Open a file from the tree.</div>
                {/if}
              {/key}
              {#if dropTarget?.groupId === g.id}
                <div class="drop-overlay" class:right={dropTarget?.zone === 'right'}></div>
              {/if}
            </div>
          </section>
        {/each}
      </div>
      </div>
      <!-- Terminal stays mounted when the panel is hidden — toggling the
           panel must not kill the running shell session. CSS-hide, like the
           sidebar. -->
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="resizer h" class:hidden={!layout.showBottom} onpointerdown={(e) => startDrag(e, { bottom: true })}></div>
      <section class="bottompanel" class:hidden={!layout.showBottom} style="flex-basis: {layout.bottomH}px">
        <div class="panel-tabs">
          <button type="button" class:on={bottomView === 'terminal'} onclick={() => { bottomView = 'terminal'; }}>Terminal</button>
          <button type="button" class:on={bottomView === 'problems'} onclick={() => { bottomView = 'problems'; }}>Problems</button>
          <button type="button" class:on={bottomView === 'ports'} onclick={() => { bottomView = 'ports'; }}>Ports</button>
          <button type="button" class:on={bottomView === 'lsp'} onclick={() => { bottomView = 'lsp'; }}>Language Servers</button>
          {#if dbt.present}<button type="button" class:on={bottomView === 'dbt'} onclick={() => { bottomView = 'dbt'; }}>dbt</button>{/if}
        </div>
        <!-- Both stay mounted: hiding the terminal must not kill the shell. -->
        <div class="panel-view" class:hidden={bottomView !== 'terminal'}>
          <TerminalPanel visible={layout.showBottom && bottomView === 'terminal'} exerciseDir={activeExerciseDir} {exerciseKnown} />
        </div>
        <div class="panel-view" class:hidden={bottomView !== 'problems'}>
          <ProblemsPanel visible={layout.showBottom && bottomView === 'problems'} />
        </div>
        <div class="panel-view" class:hidden={bottomView !== 'ports'}>
          <PortsPanel visible={layout.showBottom && bottomView === 'ports'} />
        </div>
        <div class="panel-view" class:hidden={bottomView !== 'lsp'}>
          <LspPanel visible={layout.showBottom && bottomView === 'lsp'} folder={folder} />
        </div>
        {#if dbtPanelSeen}
          <div class="panel-view" class:hidden={bottomView !== 'dbt'}>
            {#await import('./server/dbt/DbtTab.svelte') then m}<m.default visible={layout.showBottom && bottomView === 'dbt'} />{/await}
          </div>
        {/if}
      </section>
    </main>
    <!-- Kept mounted when hidden: remounting would drop repo selection and
         the in-progress commit message. CSS-hide, like the sidebar views. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="resizer v" class:hidden={!layout.showRight} onpointerdown={(e) => startDrag(e, { right: true })}>
      {#if layout.showBottom}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="corner"
          style="bottom: {layout.bottomH - 5}px"
          onpointerdown={(e) => { e.stopPropagation(); startDrag(e, { right: true, bottom: true }); }}
        ></div>
      {/if}
    </div>
    <aside class="rightpanel" class:hidden={!layout.showRight} style="flex-basis: {layout.rightW}px">
      {#if teach.settings['chat.enabled']}
        <!-- svelte-ignore a11y_interactive_supports_focus -->
        <div class="panel-tabs" role="tablist" aria-label="Right panel" onkeydown={onRightTabKey}>
          <button type="button" role="tab" id="right-tab-scm" aria-selected={rightShown === 'scm'} tabindex={rightShown === 'scm' ? 0 : -1} class:on={rightShown === 'scm'} onclick={() => { rightView = 'scm'; }}>Source Control</button>
          <button type="button" role="tab" id="right-tab-chat" aria-selected={rightShown === 'chat'} tabindex={rightShown === 'chat' ? 0 : -1} class:on={rightShown === 'chat'} onclick={showChat}>Chat</button>
        </div>
        <div class="panel-view" class:hidden={rightShown !== 'chat'}>
          <ChatPanel visible={layout.showRight && rightShown === 'chat'} {folder} startDir={browseStartPath(activeExerciseDir ?? folder)} />
        </div>
      {:else}
        <div class="panel-title">Source Control</div>
      {/if}
      <div class="panel-view" class:hidden={rightShown !== 'scm'}>
      <SourceControlPanel visible={layout.showRight && rightShown === 'scm'} repo={gitBlocked ? '' : gitAnchor} onOpenDiff={openDiff} onOpenMerge={openMerge} onOpenFile={openRepoFile} onOpenGraph={openGraph} />
      </div>
    </aside>
  </div>
  {#if toastState.list.length}
    {#await import('./server/ToastStack.svelte') then m}<m.default />{/await}
  {/if}
  <GuideStrip saveFirst={() => saveExercise(activeExerciseDir ?? '')} inHome={activeTab?.kind === 'exercises'} openExercise={activeExerciseDir} bind:height={guideHeight}
    onPanel={() => { layout.showLeft = true; sideView = 'exercises'; }} />
  <StatusBar
    host={rootInfo?.host ?? ''}
    {folder}
    bind:anchor={gitAnchor}
    bind:blocked={gitBlocked}
    tokens={activeTokens}
    tokenLabel={activeTab?.name ?? ''}
    lspPath={activeTab?.kind === 'code' ? activeTab.path : ''}
    onPickRef={(repo) => void openRefPicker(repo)}
    onOpenGraph={openGraph}
  />
</div>

  <GradeDialog {folder} saveFirst={saveExercise} onHome={openExercisesHome} onMap={showOnMap} bind:missed={missedDir} />
  {#if activeExerciseDir}
    <button
      type="button"
      class="check-solution"
      style:bottom={layout.showBottom || guideHeight ? `${(layout.showBottom ? layout.bottomH : 0) + guideHeight + 40}px` : undefined}
      style:right={layout.showRight ? `${layout.rightW + 24}px` : undefined}
      title="The grader agent reads your saved work in this exercise and answers with a pass or a hint."
      onclick={() => window.dispatchEvent(new CustomEvent('gmd:grade', { detail: { path: activeExerciseDir, name: activeExerciseDir.split('/').pop() } }))}
    >{missedDir === activeExerciseDir ? 'Check again' : 'Check solution'}</button>
  {/if}
{#if saveAs}
  <SaveAsModal
    root={rootInfo}
    {folder}
    initialName={saveAsName(saveAs.tab)}
    onCancel={() => { saveAs = null; }}
    onSave={saveAsCommit}
  />
{/if}
{#if browse}
  <WorkspaceBrowser
    mode={browse.mode === 'workspace' || browse.mode === 'lsp' ? 'workspace' : 'file'}
    title={browse.mode === 'compare' ? 'Compare With File'
      : browse.mode === 'lsp' ? `Start ${browse.kind ? lspLabel(browse.kind) : 'Language Server'} in Folder`
      : browse.mode === 'file' ? 'Open File'
      : browse.action === 'tab' ? 'Open Workspace in New Tab'
      : browse.action === 'window' ? 'Open Workspace in New Window'
      : 'Open Workspace'}
    start={browseStartPath()}
    onCancel={() => { browse = null; }}
    onPick={browsePick}
  />
{/if}
{#if pasteCompare}
  <!-- Reading the clipboard needs a secure context that plain-http LAN serving
       does not provide, but a paste event always carries its data — so the bar
       arms a catcher and fires on the paste itself. The buttons are only there
       for the hand-edited case. -->
  <div class="paste-bar">
    <span class="paste-hint">Paste (⌘V / Ctrl+V) to compare <strong>{activeTab?.name ?? ''}</strong> with the clipboard</span>
    <!-- svelte-ignore a11y_autofocus -->
    <textarea
      class="paste-catch"
      rows="1"
      autofocus
      bind:value={pasteText}
      onpaste={onPasteEvent}
      oninput={onPasteInput}
      onkeydown={(e) => { if (e.key === 'Escape') cancelPasteCompare(); }}
      placeholder="paste here…"
    ></textarea>
    <button type="button" disabled={!pasteText} onclick={() => pasteCapture(pasteText)}>Compare</button>
    <button type="button" onclick={cancelPasteCompare}>Cancel</button>
  </div>
{/if}

<style>
  .paste-bar {
    position: fixed;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 60;
    display: flex;
    align-items: center;
    gap: 8px;
    width: min(720px, 92vw);
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid #505050;
    border-radius: 6px;
    background: #232323;
    color: #c5c8c6;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
    font-size: 12px;
  }
  .paste-hint {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .paste-catch {
    flex: 1;
    min-width: 80px;
    height: 24px;
    box-sizing: border-box;
    resize: none;
    overflow: hidden;
    white-space: pre;
    padding: 3px 6px;
    border: 1px solid #505050;
    border-radius: 3px;
    background: #1e1e1e;
    color: #c5c8c6;
    font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .paste-catch:focus {
    outline: none;
    border-color: #e58520;
  }
  .paste-bar button {
    padding: 3px 10px;
    font-size: 12px;
    border: 1px solid #505050;
    border-radius: 3px;
    background: #2d2d2d;
    color: #c5c8c6;
    cursor: pointer;
  }
  .paste-bar button:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .paste-bar button:not(:disabled):hover { background: #3a3a3a; }

  .app {
    display: flex;
    flex-direction: column;
    /* Viewport units are not zoomed: divided by gh-md-editor.window.zoom so the
       zoomed app still fills the window. */
    height: calc(100vh / var(--gmd-zoom, 1));
    width: calc(100vw / var(--gmd-zoom, 1));
    overflow: hidden;
    background: #1e1e1e;
    color: #c5c8c6;
    font-family: system-ui, -apple-system, sans-serif;
  }
  .titlebar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 12px;
    font-size: 12px;
    border-bottom: 1px solid #404040;
    background: #272727;
    white-space: nowrap;
    overflow: hidden;
  }
  .app-name { font-weight: 700; }
  .root-path {
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    color: #949494;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .crumb-row { display: flex; flex: none; align-items: center; min-width: 0; }
  .crumb-row:has(> :global(*)) { border-bottom: 1px solid #2d2d2d; }
  .crumb-row > :global(.crumbs) { flex: 1 1 0; min-width: 160px; border-bottom: 0; }
  .crumb-place { flex: 0 1 auto; min-width: 0; margin-left: auto; padding: 0 10px; }
  /* A phone-width window showing the Exercises home: the side panels would
     squeeze it to ~150 px, so the learning page takes the whole width. */
  @media (max-width: 699px) {
    .body.learn > .activitybar, .body.learn > .sidebar, .body.learn > .resizer, .body.learn > .rightpanel { display: none; }
  }
  .body {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: row;
  }
  /* "Almost there": a soft nudge, not an alarm. */
  .body.shake { animation: gmd-shake 0.5s ease-in-out; }
  @keyframes gmd-shake {
    20% { transform: translateX(-6px); }
    40% { transform: translateX(5px); }
    60% { transform: translateX(-3px); }
    80% { transform: translateX(2px); }
  }
  .check-solution {
    position: fixed;
    right: 24px;
    bottom: 40px;
    z-index: 50;
    padding: 7px 16px;
    border: 1px solid #2ea043;
    border-radius: 18px;
    background: #238636;
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  }
  .check-solution:hover { background: #2ea043; }
  .sidebar {
    flex: 0 0 auto;
    min-width: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    border-right: 1px solid #404040;
  }
  .side-view {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .activitybar {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 0;
    background: #1e1e1e;
    border-right: 1px solid #404040;
  }
  .activitybar button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    padding: 0;
    border: none;
    border-left: 2px solid transparent;
    background: transparent;
    color: #8a8a8a;
    cursor: pointer;
  }
  .activitybar button:hover { color: #c5c8c6; }
  .activitybar button.on {
    color: #c5c8c6;
    border-left-color: #e58520;
  }
  .activitybar svg {
    width: 19px;
    height: 19px;
    fill: currentColor;
  }
  .hidden { display: none !important; }
  .center {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .resizer {
    flex: 0 0 4px;
    background: transparent;
    transition: background 0.12s ease-in;
    z-index: 2;
  }
  .resizer:hover,
  .resizer:active { background: #e58520; }
  .resizer.v { cursor: col-resize; position: relative; }
  .resizer.h { cursor: row-resize; }
  .corner {
    position: absolute;
    left: -5px;
    width: 14px;
    height: 14px;
    cursor: nwse-resize;
    z-index: 3;
  }
  .bottompanel {
    flex: 0 0 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-top: 1px solid #404040;
    background: #1e1e1e;
  }
  .rightpanel {
    flex: 0 0 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    border-left: 1px solid #404040;
    background: #1e1e1e;
  }
  .panel-title {
    flex: 0 0 auto;
    padding: 6px 12px 4px;
    font-size: 11px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #949494;
  }
  .layout-toggles {
    margin-left: auto;
    display: flex;
    gap: 2px;
  }
  .layout-toggles button {
    border: none;
    background: transparent;
    color: #949494;
    padding: 2px 4px;
    border-radius: 4px;
    cursor: pointer;
    display: flex;
    align-items: center;
  }
  .layout-toggles button:hover { background: #444444; }
  .layout-toggles button.on { color: #c5c8c6; }
  .version-badge {
    flex: 0 0 auto;
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11px;
    color: #949494;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 3px;
    padding: 1px 6px;
    cursor: pointer;
  }
  .version-badge:hover:not(:disabled) { background: #3a3a3a; color: #c5c8c6; }
  .version-badge:disabled { cursor: default; }
  .version-badge.busy, .version-badge.failed { color: #e58520; }
  .version-badge.failed { border-color: #e58520; }
  .cmd-center {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    flex: 0 1 440px;
    min-width: 120px;
    margin: 0 auto;
    box-sizing: border-box;
    background: #1e1e1e;
    border: 1px solid #404040;
    border-radius: 6px;
    color: #949494;
    font-size: 12px;
    padding: 2px 10px;
    cursor: pointer;
  }
  .cmd-center:hover { border-color: #e58520; color: #c5c8c6; }
  .cmd-center-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Explorer sidebar = stacked sections (tree + outline), VS Code style. */
  .side-view.stack { display: flex; flex-direction: column; min-height: 0; }
  .stack-item { display: flex; flex-direction: column; min-height: 0; }
  .stack-item.grow { flex: 1 1 auto; }
  .stack-item.recent { flex: 0 0 auto; border-bottom: 1px solid #404040; }
  /* Ten rows is short, but a narrow window is shorter — cap and scroll rather
     than pushing the tree off the bottom. */
  .stack-item.recent .section-body { max-height: 40vh; overflow: auto; }
  .recent-empty { padding: 6px 10px; opacity: 0.6; font-size: 12px; }
  .recent-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 3px 8px;
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    font-size: 13px;
    cursor: pointer;
    text-align: left;
  }
  .recent-row:hover { background: rgba(127, 127, 127, 0.16); }
  .recent-row.current { background: rgba(229, 133, 32, 0.16); }
  .recent-row .icon { width: 16px; height: 16px; flex: 0 0 auto; }
  .recent-name { flex: 0 0 auto; }
  .recent-dir {
    flex: 1;
    min-width: 0;
    opacity: 0.55;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rw-scrim { position: fixed; inset: 0; z-index: 40; }
  .rw-menu {
    position: fixed;
    z-index: 41;
    min-width: 180px;
    padding: 4px;
    background: #232323;
    border: 1px solid #505050;
    border-radius: 6px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
    display: flex;
    flex-direction: column;
  }
  .rw-menu button {
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    font-size: 13px;
    text-align: left;
    padding: 5px 10px;
    border-radius: 4px;
    cursor: pointer;
  }
  .rw-menu button:hover { background: #3a3a3a; }
  /* Insertion caret for tab reordering. Takes real width so the tabs part
     around it, which is the whole feedback — no ghost, no animation. */
  .tab-caret {
    flex: 0 0 auto;
    width: 2px;
    height: 30px;
    background: #e58520;
    pointer-events: none;
  }
  .stack-item.outline { flex: 0 0 auto; border-top: 1px solid #404040; }
  /* Height comes from the inline flex-basis the resizer writes; shrinking is
     allowed so a short window cannot push the tree out entirely. */
  .stack-item.outline.open { flex-grow: 0; flex-shrink: 1; min-height: 60px; }
  .section-head {
    display: flex;
    align-items: center;
    width: 100%;
    padding-right: 4px;
    box-sizing: border-box;
  }
  .sec-main {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    padding: 5px 8px;
    background: none;
    border: 0;
    color: inherit;
    font: inherit;
    font-size: 11px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    opacity: 0.8;
    cursor: pointer;
    text-align: left;
  }
  .section-head:hover { background: rgba(127, 127, 127, 0.16); }
  .sec-btn {
    flex: 0 0 auto;
    background: none;
    border: 0;
    color: inherit;
    cursor: pointer;
    padding: 2px;
    line-height: 0;
    border-radius: 3px;
    opacity: 0.8;
  }
  .sec-btn:hover { background: rgba(127, 127, 127, 0.28); }
  .sec-btn svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .sec-chev { flex: 0 0 10px; }
  .sec-sub {
    margin-left: auto;
    text-transform: none;
    letter-spacing: 0;
    opacity: 0.7;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .section-body { flex: 1; min-height: 0; overflow: hidden; }
  .panel-tabs {
    flex: 0 0 auto;
    display: flex;
    gap: 2px;
    padding: 2px 8px 0;
    border-bottom: 1px solid #404040;
    background: #272727;
  }
  .panel-tabs button {
    border: none;
    background: transparent;
    color: #949494;
    font-size: 11px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding: 4px 8px;
    cursor: pointer;
    border-bottom: 1px solid transparent;
  }
  .panel-tabs button.on { color: #c5c8c6; border-bottom-color: #e58520; }
  .panel-view {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .groups {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: row;
  }
  .group {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .drop-overlay {
    position: absolute;
    inset: 0;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(229, 133, 32, 0.45);
    pointer-events: none;
    z-index: 5;
  }
  .drop-overlay.right {
    left: 50%;
  }
  .main {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  /* Wraps like VS Code with wrapTabs on: never a horizontal scrollbar, at most
     three 30px rows, then it scrolls vertically inside itself. border-box is
     global, so the 1px bottom border is added on top of the three rows. */
  .tab-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 0 6px;
  }
  .tab-action {
    display: grid;
    place-items: center;
    width: 24px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: none;
    color: #c5c5c5;
    cursor: pointer;
  }
  .tab-action:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }
  .tab-action.off { opacity: 0.4; }
  .tab-action.off:hover { opacity: 0.8; }
  .tab-action-hint { font-size: 11px; color: #888; padding: 0 4px; white-space: nowrap; }
  .tabstrip {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: stretch;
    overflow-x: hidden;
    overflow-y: auto;
    max-height: calc(3 * 30px + 1px);
    border-bottom: 1px solid #404040;
    background: #272727;
    min-height: 31px;
  }
  /* Sized to the full name, no cap. max-width only stops a name wider than
     the whole group from overflowing it; that is the one case it ellipsizes. */
  .tab {
    flex: 0 0 auto;
    height: 30px;
    max-width: 100%;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 8px 0 12px;
    font-size: 12px;
    border-right: 1px solid #404040;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
    background: #353535;
  }
  /* Active tab matches the editor surface; the underline is orange only in the
     group that holds focus, grey in the others. */
  .tab.active {
    background: #1e1e1e;
    box-shadow: inset 0 -2px 0 #7a7a7a;
  }
  .group:focus-within .tab.active { box-shadow: inset 0 -2px 0 #e58520; }
  .tab.preview .tab-name { font-style: italic; }
  .compiled-tab { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .compiled-body { flex: 1; min-height: 0; }
  .tab-icon { width: 16px; height: 16px; flex: 0 0 auto; margin-right: -2px; }
  .tab-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .tab-dir {
    flex: 0 0 auto;
    color: #8a8a8a;
    font-size: 10.5px;
  }
  /* The slot is always reserved (visibility, never display), so a tab is the
     same width hovered or not. × shows on the active tab and on hover; an
     unsaved tab shows ● in its place, which turns into × on hover. */
  .tab-close {
    flex: 0 0 auto;
    display: grid;
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
    padding: 2px 4px;
    border-radius: 4px;
    visibility: hidden;
  }
  .tab-close > span { grid-area: 1 / 1; text-align: center; }
  .tab-close .glyph-dot { color: #e58520; font-size: 10px; align-self: center; visibility: hidden; }
  .tab.active .tab-close,
  .tab:hover .tab-close,
  .tab-close.dirty { visibility: visible; }
  .tab-close.dirty .glyph-x { visibility: hidden; }
  .tab-close.dirty .glyph-dot { visibility: visible; }
  .tab:hover .tab-close.dirty .glyph-x { visibility: visible; }
  .tab:hover .tab-close.dirty .glyph-dot { visibility: hidden; }
  .tab-close:hover { background: #444444; }
  /* The pin is a state, not a hover affordance: always shown. */
  .tab-pin { visibility: visible; }
  .tab-pin .glyph-x { display: grid; place-items: center; }
  .content {
    flex: 1 1 0;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }
  .stalebar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 10px;
    background: #3a3223;
    border-bottom: 1px solid #5a4a2a;
    color: #e2c08d;
    font-size: 12px;
  }
  .stalebar span {
    flex: 1 1 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .stalebar button {
    flex: 0 0 auto;
    background: #2d2d2d;
    color: #c5c8c6;
    border: 1px solid #505050;
    border-radius: 4px;
    padding: 1px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .stalebar button:hover { background: #3a3a3a; }
  .placeholder {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #949494;
    font-size: 13px;
    padding: 20px;
    text-align: center;
  }
  /* The row keeps its own hover tint; the wrapper only exists to hang the two
     open buttons off the end of it without nesting a button in a button. */
  .recent-item { display: flex; align-items: center; }
  .recent-item .recent-row { flex: 1; min-width: 0; }
  .recent-acts {
    flex: none;
    display: flex;
    visibility: hidden;
    padding-right: 4px;
  }
  .recent-item:hover .recent-acts,
  .recent-item:focus-within .recent-acts { visibility: visible; }
  .recent-act {
    border: 0;
    background: none;
    color: #6e7681;
    cursor: pointer;
    padding: 0 3px;
    font: inherit;
    line-height: 1;
  }
  .recent-act:hover { color: #c5c8c6; }
</style>
