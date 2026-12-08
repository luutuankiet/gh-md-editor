<script lang="ts">
  // Results grid for dbt previews: only the rows in view are in the DOM (fixed row height), sticky
  // header, click a header to sort, NULL dimmed. Fast at 500 rows x many columns.
  let { columns, rows }: { columns: { name: string; type: string }[]; rows: unknown[][] } = $props();
  const RH = 22, COLW = 160, NUMW = 52, OVER = 8;
  let scroller: HTMLDivElement;
  let top = $state(0), height = $state(300);
  let sortCol = $state(-1), sortDir = $state(1);
  const order = $derived.by(() => {
    const idx = rows.map((_, i) => i);
    if (sortCol < 0) return idx;
    const c = sortCol, d = sortDir;
    return idx.sort((a, b) => {
      const x = rows[a][c], y = rows[b][c];
      if (x === y) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * d;
    });
  });
  const first = $derived(Math.max(0, Math.floor(top / RH) - OVER));
  const last = $derived(Math.min(order.length, Math.ceil((top + height) / RH) + OVER));
  const tpl = $derived(NUMW + 'px repeat(' + columns.length + ', ' + COLW + 'px)');
  const width = $derived(NUMW + columns.length * COLW);
  function sortBy(i: number) { if (sortCol === i) { sortDir = -sortDir; if (sortDir === 1) sortCol = -1; } else { sortCol = i; sortDir = 1; } }
  const show = (v: unknown) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));
</script>

<div class="grid" bind:this={scroller} bind:clientHeight={height} onscroll={() => (top = scroller.scrollTop)} role="grid" aria-rowcount={rows.length + 1}>
  <div class="row head" style="grid-template-columns: {tpl}; width: {width}px">
    <div class="num">#</div>
    {#each columns as c, i (i)}<button type="button" class="cell" title="{c.name} ({c.type})" onclick={() => sortBy(i)}>{c.name}{sortCol === i ? (sortDir > 0 ? ' ▲' : ' ▼') : ''}</button>{/each}
  </div>
  <div class="body" style="height: {order.length * RH}px; width: {width}px">
    {#each order.slice(first, last) as ri, k (ri)}
      <div class="row" style="grid-template-columns: {tpl}; top: {(first + k) * RH}px; width: {width}px">
        <div class="num">{ri + 1}</div>
        {#each rows[ri] as v, ci (ci)}<div class="cell" class:null={v == null}>{v == null ? 'NULL' : show(v)}</div>{/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .grid { overflow: auto; height: 100%; font-family: var(--mono, monospace); font-size: 12px; position: relative; contain: strict; }
  .row { display: grid; height: 22px; line-height: 22px; }
  .body { position: relative; }
  .body .row { position: absolute; left: 0; border-bottom: 1px solid rgba(255,255,255,.05); }
  .head { position: sticky; top: 0; z-index: 1; background: var(--bg-2, #252526); border-bottom: 1px solid var(--border, #444); }
  .cell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-right: 1px solid rgba(255,255,255,.06); }
  button.cell { font: inherit; font-weight: 600; text-align: left; background: none; color: inherit; border: none; border-right: 1px solid rgba(255,255,255,.06); cursor: pointer; }
  .num { opacity: .5; text-align: right; padding-right: 6px; position: sticky; left: 0; background: var(--bg-1, #1e1e1e); }
  .head .num { background: var(--bg-2, #252526); }
  .null { opacity: .4; font-style: italic; }
</style>
