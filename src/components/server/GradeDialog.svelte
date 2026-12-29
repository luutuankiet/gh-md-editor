<script lang="ts">
  import { teach } from '../../lib/teach.svelte';
  import { tick } from 'svelte';
  import { exerciseUrl, loadFleet, loadHome, openFromHome, titleOf } from '../../lib/exercises-home.svelte';
  import { countOf, finishFocus, focus, loadFocus, nextAfter, rowsOf, urlOfRow, type FocusRow } from '../../lib/focus.svelte';
  import { STATE_WORDS } from '../../lib/learn-words';
  import { tip } from '../../lib/tip';
  import InlineCode from './learn/InlineCode.svelte';

  let { folder, saveFirst, onHome, onMap, missed = $bindable(null) }: {
    folder: string;
    // The grader reads the disk: write this exercise's open edits first.
    // Resolves to the names of the files that are still unsaved, and the folder
    // the exercise is in now: a save can find that it was moved.
    saveFirst: (dir: string) => Promise<{ unsaved: string[]; dir: string }>;
    // After a pass: back to the exercises home, which names the next step.
    onHome: () => void;
    onMap: (dir: string) => void;
    /** The exercise whose last check was a miss. */
    missed?: string | null;
  } = $props();

  // Grading dialog. Opens on a `gmd:grade` window event, streams the grader's
  // output while it works, then shows the verdict: pass, or "almost there"
  // with one hint. The confetti or shake arrives separately over /api/events,
  // so every open browser celebrates, not only this one.
  type Phase = 'idle' | 'running' | 'done';
  let phase = $state<Phase>('idle');
  let target = $state<{ path: string; name: string } | null>(null);
  let lines = $state<{ text: string; err?: boolean }[]>([]);
  let verdict = $state<'pass' | 'retry' | null>(null);
  let message = $state('');
  // After a verdict the streamed log folds behind a toggle; only the message shows.
  let showLog = $state(false);
  // "Almost there" is the title already, so a message that opens with it drops it.
  const shownMessage = $derived(verdict === 'retry' ? message.replace(/^\s*almost there\s*[!:.,;-]*\s*/i, '') : message);
  // After a pass: the active session, and what the panel's "Next" would open.
  const session = $derived(verdict === 'pass' && focus.active ? focus.sessions[focus.active] ?? null : null);
  const passedId = $derived(`ex:${(target?.path ?? '').split('/').slice(-2).join('/')}`);
  const rows = $derived(session ? rowsOf(session) : []);
  const next = $derived(session ? nextAfter(session.id, rows, passedId) : null);
  const nextHost = $derived(next && !next.here ? next.away.find((a) => a.url)?.host : null);
  const sessionDone = $derived(rows.length > 0 && countOf(rows.filter((r) => r.id !== passedId)).left === 0);
  // An address whose new tab the browser refused.
  let blocked = $state<string | null>(null);

  function openNextRow(row: FocusRow) {
    if (row.here?.inWorkspace) { close(false); openFromHome(row.here.path); return; }
    if (row.start?.main) { close(false); row.start.run(); return; }
    const url = row.here ? exerciseUrl(row.here) : urlOfRow(row);
    if (!url) return;
    const tab = window.open(url, '_blank');
    if (!tab) { blocked = url; return; }
    tab.opener = null;
    close();
  }

  // No verdict: the reason in plain words, and the one thing to do.
  const trouble = $derived.by(() => {
    if (notSaved) return message;
    const said = `${message}\n${lines.map((l) => l.text).join('\n')}`;
    if (/could not start the grader/i.test(message)) return 'The grader agent could not start on this host. Look at the grader command in Settings, then check again.';
    if (/not (logged|signed) in|please (log|sign) ?in|run \/login|unauthori[sz]ed|authentication|invalid api key/i.test(said)) return 'The grader agent is not signed in on this host. Sign in to it in a terminal, then check again.';
    if (/timed? ?out/i.test(said)) return 'The grader agent took too long and stopped. Check again.';
    if (/without a verdict line/i.test(message)) return `The grader agent stopped before it gave a result. ${lines.length ? 'Read its log below, then check' : 'Check'} again.`;
    if (/failed to fetch|networkerror|load failed/i.test(message)) return 'The server did not answer. See that it is running, then check again.';
    return message ? `The check did not run: ${message}` : 'The connection ended before the result came. Check again.';
  });
  let sessionId = $state<string | null>(null);
  let notSaved = $state(false);
  let mainEl = $state<HTMLButtonElement | null>(null);
  let logEl = $state<HTMLDivElement | null>(null);
  let ctrl: AbortController | null = null;

  async function run() {
    if (!target) return;
    ctrl?.abort();
    ctrl = new AbortController();
    phase = 'running';
    lines = [];
    verdict = null;
    showLog = false;
    message = '';
    sessionId = null;
    notSaved = false;
    blocked = null;
    const mine = ctrl;
    // Read while the grader works, so a pass can name the next exercise at once.
    void loadFleet();
    const lists = Promise.allSettled([loadFocus(), loadHome(folder)]);
    const { unsaved, dir } = await saveFirst(target.path);
    if (mine.signal.aborted || !target) return;
    target.path = dir;
    if (unsaved.length) {
      message = `${unsaved.join(', ')} could not be saved, so the grader agent would read an older version. Save it, then check again.`;
      notSaved = true;
      phase = 'done';
      return;
    }
    try {
      const res = await fetch('/api/exercises/grade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: target.path }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const raw = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (raw) handle(raw);
        }
      }
      if (buf.trim()) handle(buf.trim());
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      message = String((e as Error)?.message ?? e);
    }
    if (verdict === 'pass') await lists;
    if (mine.signal.aborted) return;
    if (verdict === 'retry') missed = target.path;
    else if (verdict === 'pass' && missed === target.path) missed = null;
    phase = 'done';
  }

  function handle(raw: string) {
    let m: { t?: string; text?: string; err?: boolean; verdict?: 'pass' | 'retry' | null; message?: string; session_id?: string; movedTo?: string };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'line') {
      lines = [...lines, { text: m.text ?? '', err: m.err }];
      queueMicrotask(() => logEl?.scrollTo({ top: logEl.scrollHeight }));
    } else if (m.t === 'done') {
      verdict = m.verdict ?? null;
      message = m.message ?? '';
      sessionId = m.session_id ?? null;
      // Moved while it was graded: the chat, the map and the next check use the new place.
      if (m.movedTo && target) target.path = m.movedTo;
    }
  }

  // Back to the text, unless the click opens something else.
  function close(toEditor = true) {
    ctrl?.abort();
    phase = 'idle';
    target = null;
    if (toEditor) requestAnimationFrame(() => {
      const editor = [...document.querySelectorAll<HTMLElement>('.cm-editor .cm-content')].find((el) => el.offsetParent);
      (editor ?? document.querySelector<HTMLElement>('.check-solution'))?.focus();
    });
  }
  // The keys belong to the dialog: the focus is on its main button.
  $effect(() => { if (phase !== 'idle') void tick().then(() => mainEl?.focus()); });

  function startChat() {
    if (!target || !sessionId) return;
    window.dispatchEvent(new CustomEvent('gmd:new-chat', {
      detail: { cwd: target.path, resume: sessionId, label: `chat: ${target.name}`, origin: 'grading' },
    }));
    close(false);
  }

  $effect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (!d?.path) return;
      target = { path: d.path, name: d.name ?? d.path.split('/').pop() };
      void run();
    };
    window.addEventListener('gmd:grade', on);
    return () => window.removeEventListener('gmd:grade', on);
  });
</script>

<svelte:window onkeydown={(e) => { if (phase !== 'idle' && e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); close(); } }} />

{#if phase !== 'idle' && target}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="gback" onclick={(e) => { if (e.target === e.currentTarget && phase === 'done') close(); }}>
    <div class="gdlg" class:retry={phase === 'done' && verdict === 'retry'} role="dialog" aria-modal="true" aria-label="Check solution">
      <div class="gex">{titleOf(target.name)}</div>
      {#if phase === 'running'}
        <h2>Checking your solution</h2>
        <p class="gsub">The grader agent is reading your saved work.</p>
      {:else if verdict === 'pass'}
        <h2 class="ok">{STATE_WORDS.passed.word}</h2>
        <p class="gsub">The grader agent accepted your solution.{sessionDone ? ' This session is done.' : ''}</p>
        <p class="gmsg"><InlineCode text={message} /></p>
      {:else if verdict === 'retry'}
        <h2 class="amber">Not yet</h2>
        <p class="gsub">The grader agent read your saved work and left a hint. Nothing is lost.</p>
        <p class="gmsg"><InlineCode text={shownMessage} /></p>
      {:else}
        <h2>No result</h2>
        <p class="gsub">This does not count as a try. {notSaved ? 'Your edits are still open in the editor.' : 'Nothing is lost.'}</p>
        <p class="gmsg">{trouble}</p>
      {/if}
      {#if blocked}<p class="gmsg">The browser blocked the new tab. <a href={blocked} target="_blank" rel="noopener" use:tip={'Opens the next exercise in a new tab.'}>Open it here</a></p>{/if}
      {#if phase === 'done' && verdict}
        <div class="glinks">
          <button type="button" class="glink" use:tip={'What the grader agent wrote while it worked.'} onclick={() => (showLog = !showLog)}>{showLog ? 'Hide' : 'Show'} grader log</button>
          {#if verdict === 'pass'}
            <button type="button" class="glink" use:tip={'See where this exercise belongs in your skills.'} onclick={() => { const dir = target!.path; close(false); onMap(dir); }}>Show on Map</button>
            <button type="button" class="glink" use:tip={'Asks the grader agent to read your saved work once more.'} onclick={() => void run()}>Check again</button>
          {/if}
        </div>
      {/if}
      <div class="glog" class:small={phase === 'done'} class:hidden={phase === 'done' && (verdict ? !showLog : !lines.length)} bind:this={logEl}>
        {#each lines as l, i (i)}
          <div class:err={l.err}>{l.text}</div>
        {/each}
        {#if phase === 'running'}<div class="gdots">…</div>{/if}
      </div>
      {#if phase === 'done'}
        <div class="gbtns">
          {#if sessionId && teach.settings['chat.enabled']}
            <button type="button" use:tip={'Opens a chat with the grader agent about this check.'} onclick={startChat}>Start a chat</button>
          {/if}
          {#if verdict === 'pass'}
            <button type="button" use:tip={'Closes this and goes back to your work.'} onclick={() => close()}>Stay here</button>
            {#if next}
              <button type="button" class="primary" bind:this={mainEl} use:tip={`Opens the next exercise that is not done: ${next.title}.${nextHost ? ` It is on ${nextHost} and opens there, in a new tab.` : ''}`} onclick={() => openNextRow(next)}>Next{nextHost ? ` on ${nextHost}` : ''}: {next.title}</button>
            {:else if session && sessionDone}
              <button type="button" class="primary" bind:this={mainEl} use:tip={'Ends the session. Your work, notes and results are kept, and you can reopen it.'} onclick={() => { void finishFocus(session.id); close(); }}>Finish session</button>
            {:else}
              <button type="button" class="primary" bind:this={mainEl} use:tip={'Opens the Exercises page, which names the next step.'} onclick={() => { close(false); onHome(); }}>See what is next</button>
            {/if}
          {:else if verdict === 'retry'}
            <button type="button" use:tip={'Asks the grader agent to read your saved work once more.'} onclick={() => void run()}>Check again</button>
            <button type="button" class="primary amber" bind:this={mainEl} use:tip={'Closes this so you can change your solution. Then press Check again.'} onclick={() => close()}>Keep working</button>
          {:else}
            <button type="button" use:tip={'Closes this and goes back to your work.'} onclick={() => close()}>Close</button>
            <button type="button" class="primary" bind:this={mainEl} use:tip={'Asks the grader agent to read your saved work once more.'} onclick={() => void run()}>Check again</button>
          {/if}
        </div>
      {:else}
        <div class="gbtns"><button type="button" bind:this={mainEl} use:tip={'Stops this check. Your work is kept.'} onclick={() => close()}>Cancel</button></div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .gback {
    position: fixed; inset: 0; z-index: 900; display: flex; align-items: center; justify-content: center;
    background: rgba(0, 0, 0, 0.45);
  }
  .gdlg {
    width: min(560px, 92vw); max-height: 80vh; display: flex; flex-direction: column; gap: 8px;
    padding: 20px 22px 16px; background: #1f1f1f; color: #c5c8c6;
    border: 1px solid #404040; border-radius: 10px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  }
  .gex { font-size: 11px; line-height: 1.4; letter-spacing: 0.06em; text-transform: uppercase; color: #8a8a8a; }
  h2 { margin: 0; font-size: 20px; font-weight: 600; color: #e6e6e6; }
  h2.ok { color: #3fb950; }
  .gsub { margin: 0; color: #949494; }
  .gmsg { margin: 0; white-space: pre-wrap; line-height: 1.45; }
  .glog {
    flex: 1 1 auto; min-height: 120px; max-height: 40vh; overflow-y: auto; padding: 8px 10px;
    background: #151515; border: 1px solid #333; border-radius: 6px;
    font: 12px/1.5 ui-monospace, 'SF Mono', Menlo, monospace; color: #a8a8a8; white-space: pre-wrap;
  }
  .glog.small { min-height: 0; max-height: 20vh; }
  .glog .err { color: #f0883e; }
  .gdots { animation: pulse 1s infinite; }
  @keyframes pulse { 50% { opacity: 0.3; } }
  .gbtns { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
  .gbtns button {
    padding: 6px 14px; border: 1px solid #404040; border-radius: 6px; background: #2b2b2b;
    color: #c5c8c6; font-size: 13px; cursor: pointer;
  }
  .gbtns button:hover { border-color: #6a6a6a; }
  .gbtns button.primary { background: #238636; border-color: #2ea043; color: #fff; }
  .gbtns button.primary:hover { background: #2ea043; }
  /* Retry: amber title and a warm left accent; pass stays green. */
  .gdlg.retry { border-color: #5a4520; border-left: 4px solid #f5a623; }
  h2.amber { color: #f5a623; }
  .gbtns button.primary.amber { background: #b7791f; border-color: #f5a623; }
  .gbtns button.primary.amber:hover { background: #d08a22; }
  .glinks { display: flex; gap: 16px; }
  .gbtns .primary { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .gmsg a { color: #6cb6ff; }
  .glink { padding: 0; border: none; background: transparent; color: #8a8a8a; font-size: 12px; cursor: pointer; text-decoration: underline; }
  .glog.hidden { display: none; }
</style>
