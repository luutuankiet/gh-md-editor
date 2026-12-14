<script lang="ts">
  // Exercises activity view: every teaching-exercises/<topic>/<exercise>
  // under the workspace, with its state. Status sits on the LEFT of each row
  // so a long name truncates on the right without hiding whether it is done.
  let { folder, visible = true, onOpen }: {
    folder: string;
    visible?: boolean;
    onOpen: (path: string, opts: { pinned: boolean }) => void;
  } = $props();

  type Exercise = {
    name: string; path: string; exFile: string | null;
    state: 'new' | 'attempted' | 'done';
    lastVerdict: string | null; lastMessage: string | null; lastSessionId: string | null;
  };
  type Topic = { name: string; path: string; root: string; done: number; total: number; exercises: Exercise[] };

  let topics = $state<Topic[]>([]);
  let error = $state<string | null>(null);
  let loaded = $state(false);
  let folded = $state<Record<string, boolean>>({});
  let menu = $state<{ x: number; y: number; ex: Exercise } | null>(null);

  async function refresh() {
    try {
      const res = await fetch(`/api/exercises?folder=${encodeURIComponent(folder || '.')}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      topics = body.topics ?? [];
      error = null;
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    } finally {
      loaded = true;
    }
  }

  $effect(() => { if (visible) void refresh(); });
  $effect(() => {
    const on = () => void refresh();
    window.addEventListener('gmd:exercises', on);
    return () => window.removeEventListener('gmd:exercises', on);
  });
  $effect(() => {
    if (!menu) return;
    const close = () => { menu = null; };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  });

  const pct = (t: Topic) => (t.total ? Math.round((t.done / t.total) * 100) : 0);
  const icon = (ex: Exercise) => (ex.state === 'done' ? '✅' : ex.state === 'attempted' ? '🟡' : '⚪');

  function check(ex: Exercise) {
    window.dispatchEvent(new CustomEvent('gmd:grade', { detail: { path: ex.path, name: ex.name } }));
  }

  async function markComplete(ex: Exercise) {
    menu = null;
    await fetch('/api/exercises/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ex.path }),
    }).catch(() => {});
    void refresh();
  }
</script>

<div class="xpanel">
  <div class="xbar">
    <span class="xbar-label">Exercises</span>
    <span class="xbar-gap"></span>
    <button type="button" class="xbar-btn" title="Refresh" onclick={() => void refresh()}>↻</button>
  </div>
  <ul class="xlist">
    {#each topics as t (t.path)}
      <li>
        <button type="button" class="xrow topic" title={t.path} onclick={() => (folded[t.path] = !folded[t.path])}>
          <span class="xstat pct" class:full={t.done === t.total}>{pct(t)}%</span>
          <span class="xchev" class:open={!folded[t.path]}>▸</span>
          <span class="xname">{t.name}</span>
          <span class="xcount">{t.done}/{t.total}</span>
        </button>
        {#if !folded[t.path]}
          <ul>
            {#each t.exercises as ex (ex.path)}
              <li class="xex">
                <button
                  type="button"
                  class="xrow ex"
                  title={ex.lastMessage ? `${ex.name}\n\n${ex.lastMessage}` : ex.name}
                  onclick={() => ex.exFile && onOpen(ex.exFile, { pinned: true })}
                  oncontextmenu={(e) => { e.preventDefault(); menu = { x: e.clientX, y: e.clientY, ex }; }}
                >
                  <span class="xstat">{icon(ex)}</span>
                  <span class="xname">{ex.name}</span>
                </button>
                <button type="button" class="xcheck" title="Check solution" onclick={() => check(ex)}>Check</button>
              </li>
            {/each}
          </ul>
        {/if}
      </li>
    {/each}
  </ul>
  {#if loaded && topics.length === 0}
    <div class="xempty">{error ?? 'No teaching-exercises/ folder in this workspace.'}</div>
  {/if}
  {#if menu}
    <div class="xmenu" role="menu" style="left: {menu.x}px; top: {menu.y}px">
      <button type="button" role="menuitem" onclick={() => menu && check(menu.ex)}>Check solution</button>
      <button type="button" role="menuitem" onclick={() => menu && markComplete(menu.ex)}>Mark complete</button>
    </div>
  {/if}
</div>

<style>
  .xpanel { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .xbar { display: flex; align-items: center; padding: 6px 8px 4px 12px; }
  .xbar-label { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #949494; }
  .xbar-gap { flex: 1 1 auto; }
  .xbar-btn { border: none; background: transparent; color: #949494; cursor: pointer; font-size: 14px; }
  .xbar-btn:hover { color: #c5c8c6; }
  .xlist, .xlist ul { margin: 0; padding: 0; list-style: none; }
  .xlist { flex: 1 1 auto; overflow-y: auto; }
  .xrow {
    display: flex; align-items: center; gap: 6px; width: 100%; min-width: 0;
    padding: 3px 8px; border: none; background: transparent; color: #c5c8c6;
    font-size: 13px; text-align: left; cursor: pointer;
  }
  .xrow:hover { background: #272727; }
  .xrow.topic { font-weight: 600; }
  .xrow.ex { padding-left: 22px; flex: 1 1 auto; }
  .xstat { flex: 0 0 auto; width: 34px; text-align: left; font-size: 12px; }
  .xrow.ex .xstat { width: 18px; }
  .pct { color: #949494; font-variant-numeric: tabular-nums; font-weight: 400; }
  .pct.full { color: #3fb950; }
  .xchev { flex: 0 0 auto; width: 10px; color: #8a8a8a; transition: transform 0.1s linear; }
  .xchev.open { transform: rotate(90deg); }
  .xname { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .xcount { flex: 0 0 auto; color: #8a8a8a; font-size: 11px; font-weight: 400; }
  .xex { display: flex; align-items: center; }
  .xex:hover { background: #272727; }
  .xex:hover .xrow { background: transparent; }
  .xcheck {
    flex: 0 0 auto; margin-right: 6px; padding: 1px 7px; border: 1px solid #404040; border-radius: 5px;
    background: #2b2b2b; color: #c5c8c6; font-size: 11px; cursor: pointer; opacity: 0;
  }
  .xex:hover .xcheck { opacity: 1; }
  .xcheck:hover { border-color: #3fb950; }
  .xempty { padding: 12px; font-size: 12px; color: #949494; }
  .xmenu {
    position: fixed; z-index: 1000; display: flex; flex-direction: column; min-width: 150px; padding: 4px;
    background: #252526; border: 1px solid #404040; border-radius: 6px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
  }
  .xmenu button { padding: 4px 10px; border: none; background: transparent; color: #c5c8c6; text-align: left; font-size: 12px; cursor: pointer; border-radius: 4px; }
  .xmenu button:hover { background: #04395e; }
</style>
