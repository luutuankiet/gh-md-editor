<script module lang="ts">
  // What this page itself saved last, per session: finding it on the server is not a change by someone else.
  const mineLast = new Map<string, string>();
</script>

<script lang="ts">
  // The notes of a focus session: plain text, saved by itself. Typed text is kept in
  // this browser until the server confirms it. Mounted once per session (keyed).
  import { onMount, tick, untrack } from 'svelte';
  import { tip } from '../../lib/tip';
  import { saveNotes, type FocusSession } from '../../lib/focus.svelte';

  let { session }: { session: FocusSession } = $props();

  const LIMIT = 20_000;
  type Kept = { text: string; at: string | null };
  // Fixed for this mount, so a save that ends after a session switch still knows its session.
  const id = untrack(() => session.id);
  const DRAFT = `gmd:focus-notes:${id}`;
  const SAVED = `gmd:focus-notes-saved:${id}`;
  const read = (key: string): Kept | null => { try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; } };
  const write = (key: string, kept: Kept) => { try { localStorage.setItem(key, JSON.stringify(kept)); } catch { /* private mode */ } };
  const clearDraft = (sent: string) => { if (read(DRAFT)?.text === sent) try { localStorage.removeItem(DRAFT); } catch { /* private mode */ } };

  // `base` and `from`: the server's text this edit began from, and its time.
  let base = $state(untrack(() => session.notes));
  let from = untrack(() => session.notesAt);
  let text = $state(untrack(() => session.notes));
  let open = $state(false);
  let saving = $state(false);
  let saved = $state(false);
  let restored = $state(false);
  let why = $state('');
  let conflict = $state<{ theirs: string; at: string | null } | null>(null);
  let earlier = $state<string | null>(null);
  let box = $state<HTMLTextAreaElement>();
  let fold = $state<HTMLButtonElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function typed() {
    saved = restored = false;
    write(DRAFT, { text, at: from });
    clearTimeout(timer);
    timer = setTimeout(() => void save(), 1000);
  }
  async function save(): Promise<void> {
    clearTimeout(timer);
    if (saving || conflict) return;
    if (text === base) { clearDraft(text); why = ''; return; }
    if (text.length > LIMIT) { why = `${(text.length - LIMIT).toLocaleString('en')} characters over the limit of ${LIMIT.toLocaleString('en')}`; return; }
    const sent = text;
    saving = true;
    why = '';
    let result = await saveNotes(id, sent, from);
    if (!result.ok && 'theirs' in result && result.theirs === mineLast.get(id)) result = await saveNotes(id, sent, result.at);
    saving = false;
    if (result.ok) {
      base = sent;
      from = result.at;
      mineLast.set(id, sent);
      write(SAVED, { text: sent, at: from });
      clearDraft(sent);
      if (text === sent) saved = true;
      else { write(DRAFT, { text, at: from }); return save(); }
    } else if ('theirs' in result) conflict = { theirs: result.theirs, at: result.at };
    else why = result.why;
  }
  function choose(how: 'both' | 'mine' | 'theirs') {
    if (!conflict) return;
    const { theirs, at } = conflict;
    const old = text;
    if (how !== 'mine') text = how === 'theirs' ? theirs : [theirs, text].filter(Boolean).join('\n\n');
    base = theirs;
    from = at;
    conflict = null;
    restored = false;
    if (text === base) { clearDraft(old); write(SAVED, { text, at }); why = ''; saved = true; }
    else { write(DRAFT, { text, at }); void save(); }
  }
  function showEarlier() {
    if (earlier === null) return;
    conflict = { theirs: session.notes, at: session.notesAt };
    text = earlier;
    earlier = null;
    open = true;
    // No time: after a reload the three choices must come back, not an overwrite.
    write(DRAFT, { text, at: null });
  }

  // Take the server's text only when nothing typed here is waiting.
  $effect(() => {
    const { notes, notesAt } = session;
    if (saving || conflict || text !== base || notes === base) return;
    // An answer that left the server before our last save can land after it: never go back to it.
    if ((notesAt ?? '') < (from ?? '')) return;
    untrack(() => arrived(notes, notesAt));
  });
  function arrived(notes: string, at: string | null) {
    const last = read(SAVED);
    if (last?.text && last.text !== notes && (at ?? '') > (last.at ?? '')) earlier = last.text;
    if (last) write(SAVED, { text: notes, at });
    base = text = notes;
    from = at;
    saved = false;
  }
  onMount(() => {
    const draft = read(DRAFT);
    if (draft && draft.text !== session.notes) {
      text = draft.text;
      from = draft.at;
      open = restored = true;
      void save();
    } else {
      if (draft) clearDraft(draft.text);
      arrived(session.notes, session.notesAt);
    }
    const hide = () => { if (document.visibilityState === 'hidden') void save(); };
    document.addEventListener('visibilitychange', hide);
    // Leave, Finish and a switch remove this block: send what is typed.
    return () => { document.removeEventListener('visibilitychange', hide); void save(); };
  });

  // Grow with the text; the style caps it at 12 lines.
  $effect(() => {
    void text;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight + 2}px`;
  });
  async function edit() { open = true; await tick(); box?.focus(); }
  async function close() { open = false; void save(); await tick(); fold?.focus(); }
</script>

<div class="fsec notes" class:closed={!open && !text} class:asking={conflict || why}>
  {#if !open && !text}
    <div><button type="button" class="fb" bind:this={fold} use:tip={'Write anything you want to remember for this session. It saves by itself.'} onclick={edit}>Add a note</button></div>
  {:else}
    <button type="button" class="ffold head" bind:this={fold} aria-expanded={open} onclick={() => (open ? close() : edit())}>{open ? '▾' : '▸'} Notes</button>
    {#if open}
      <textarea class="ftext" aria-label="Session notes" rows="3" bind:value={text} bind:this={box} oninput={typed} onblur={() => void save()}
        onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); void close(); } }}></textarea>
    {:else}
      <button type="button" class="short" title="Edit the notes" onclick={edit}>{text}</button>
    {/if}
  {/if}
  {#if conflict}
    <div role="alert">These notes were changed somewhere else.</div>
    <pre>{conflict.theirs || '(empty)'}</pre>
    <div class="fline act">
      <button type="button" class="fb go" onclick={() => choose('both')}>Keep both</button>
      <button type="button" class="fb" onclick={() => choose('mine')}>Use mine</button>
      <button type="button" class="fb" onclick={() => choose('theirs')}>Use theirs</button>
    </div>
  {:else if why}
    <div class="fline act" role="status"><span class="fgrow">Not saved: {why}.</span><button type="button" class="fb" onclick={() => void save()}>Retry</button></div>
  {:else if open}
    <small role="status">{restored ? 'Unsaved text restored. ' : ''}{saving ? 'Saving...' : saved ? 'Saved' : ''}</small>
  {/if}
  {#if earlier !== null && !conflict}
    <div class="fline" role="status"><span class="fgrow">Notes updated from another host.</span>
      <button type="button" class="fb" onclick={showEarlier}>Show my earlier text</button><button type="button" class="fb" onclick={() => (earlier = null)}>Close</button></div>
  {/if}
</div>

<style>
  .notes { flex: 0 1 auto; max-height: 60%; min-height: 0; overflow: auto; }
  /* In a short panel the block scrolls: the choices and Retry stay in sight, and the box gives way first.
     Three classes, to win over the panel's own `.fsec > .ftext`. */
  .notes > * { flex-shrink: 0; }
  /* Only the button: it must not be squeezed, or it is cut in half. */
  .notes.closed:not(.asking) { flex-shrink: 0; }
  .notes.fsec.asking > textarea.ftext { flex: 0 1 auto; min-height: calc(2lh + 10px); }
  .notes > .act { position: sticky; bottom: 0; background: #1e1e1e; }
  .notes .head { padding: 0; }
  textarea { flex: none; min-height: calc(3lh + 10px); max-height: calc(12lh + 10px); line-height: 1.4; resize: none; overflow: auto; }
  textarea:focus-visible { outline: 2px solid #58a6ff; outline-offset: -1px; }
  .short { flex: none; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; padding: 0; border: none; background: transparent; color: inherit; font: inherit; line-height: 1.4; text-align: left; white-space: pre-wrap; overflow-wrap: anywhere; cursor: text; }
  pre { flex: none; max-height: 8lh; margin: 0; padding: 4px 8px; overflow: auto; border-left: 3px solid #757a80; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
