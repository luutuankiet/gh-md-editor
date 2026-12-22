<script lang="ts">
  import { teach } from '../../lib/teach.svelte';
  import InlineCode from './learn/InlineCode.svelte';

  let { saveFirst, onHome }: {
    // The grader reads the disk: write this exercise's open edits first.
    // Resolves to the names of the files that are still unsaved.
    saveFirst: (dir: string) => Promise<string[]>;
    // After a pass: back to the exercises home, which names the next step.
    onHome: () => void;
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
  function tryAgain() {
    close();
    requestAnimationFrame(() => (document.querySelector('.cm-editor .cm-content') as HTMLElement | null)?.focus());
  }
  let sessionId = $state<string | null>(null);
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
    const mine = ctrl;
    const unsaved = await saveFirst(target.path);
    if (mine.signal.aborted || !target) return;
    if (unsaved.length) {
      message = `Not checked: ${unsaved.join(', ')} could not be saved, and the grader reads the saved file. Save it, then press Recheck.`;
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
    phase = 'done';
  }

  function handle(raw: string) {
    let m: { t?: string; text?: string; err?: boolean; verdict?: 'pass' | 'retry' | null; message?: string; session_id?: string };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'line') {
      lines = [...lines, { text: m.text ?? '', err: m.err }];
      queueMicrotask(() => logEl?.scrollTo({ top: logEl.scrollHeight }));
    } else if (m.t === 'done') {
      verdict = m.verdict ?? null;
      message = m.message ?? '';
      sessionId = m.session_id ?? null;
    }
  }

  function close() {
    ctrl?.abort();
    phase = 'idle';
    target = null;
  }

  function startChat() {
    if (!target || !sessionId) return;
    window.dispatchEvent(new CustomEvent('gmd:new-chat', {
      detail: { cwd: target.path, resume: sessionId, label: `chat: ${target.name}` },
    }));
    close();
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

{#if phase !== 'idle' && target}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="gback" onclick={(e) => { if (e.target === e.currentTarget && phase === 'done') close(); }}>
    <div class="gdlg" class:retry={phase === 'done' && verdict === 'retry'} role="dialog" aria-modal="true" aria-label="Check solution">
      <div class="gex">{target.name}</div>
      {#if phase === 'running'}
        <h2>Just one moment please 🔍</h2>
        <p class="gsub">I'm reviewing your submission..</p>
      {:else if verdict === 'pass'}
        <h2>Your submission is <span class="ok">correct!</span></h2>
        <p class="gmsg"><InlineCode text={message} /></p>
      {:else if verdict === 'retry'}
        <h2 class="amber">Almost there!</h2>
        <p class="gmsg"><InlineCode text={shownMessage} /></p>
      {:else}
        <h2>No verdict</h2>
        <p class="gmsg">{message || 'The grader finished without a verdict line. Check the log below.'}</p>
      {/if}
      {#if phase === 'done' && verdict}
        <button type="button" class="glogtoggle" onclick={() => (showLog = !showLog)}>{showLog ? 'Hide' : 'Show'} grader log</button>
      {/if}
      <div class="glog" class:small={phase === 'done'} class:hidden={phase === 'done' && verdict && !showLog} bind:this={logEl}>
        {#each lines as l, i (i)}
          <div class:err={l.err}>{l.text}</div>
        {/each}
        {#if phase === 'running'}<div class="gdots">…</div>{/if}
      </div>
      {#if phase === 'done'}
        <div class="gbtns">
          {#if sessionId && teach.settings['chat.enabled']}
            <button type="button" onclick={startChat}>Start a chat</button>
          {/if}
          <button type="button" onclick={() => void run()}>Recheck</button>
          {#if verdict === 'retry'}
            <button type="button" class="primary amber" onclick={tryAgain}>Try again</button>
          {:else if verdict === 'pass'}
            <button type="button" onclick={close}>Stay here</button>
            <button type="button" class="primary" onclick={() => { close(); onHome(); }}>See what is next</button>
          {:else}
            <button type="button" class="primary" onclick={close}>Close</button>
          {/if}
        </div>
      {:else}
        <div class="gbtns"><button type="button" onclick={close}>Cancel</button></div>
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
  .gex { font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: #8a8a8a; }
  h2 { margin: 0; font-size: 20px; font-weight: 600; color: #e6e6e6; }
  .ok { color: #3fb950; }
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
  .glogtoggle { align-self: flex-start; padding: 0; border: none; background: transparent; color: #8a8a8a; font-size: 12px; cursor: pointer; text-decoration: underline; }
  .glog.hidden { display: none; }
</style>
