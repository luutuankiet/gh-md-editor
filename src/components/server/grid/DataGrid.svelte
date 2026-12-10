<script lang="ts" module>
  export type GridColumn = { name: string; type?: string };
</script>

<script lang="ts">
  // Read-only results grid shaped like VS Code's query results: sticky header, click a header to sort
  // (ascending, descending, off; numbers and numeric strings compare as numbers, NULLs always last),
  // click a cell to select it and highlight its row, hover highlights the cell, NULL dimmed, a
  // truncated cell shows its full value as a tooltip. Only the rows in view are in the DOM (fixed row
  // height), so 10k+ rows scroll smoothly. Arrow keys move the selection; Ctrl/Cmd+C copies the cell.
  let { columns, rows, rowHeight = 26 }: { columns: GridColumn[]; rows: unknown[][]; rowHeight?: number } = $props();
  const OVER = 8, MINW = 64, MAXW = 360, SAMPLE = 200;
  let scroller: HTMLDivElement;
  let top = $state(0), height = $state(300);
  let sortCol = $state(-1), sortDir = $state(1);
  // Selection is kept by source row index, so it follows the row through a sort.
  let sel = $state<{ r: number; c: number } | null>(null);
  $effect(() => { void rows; sel = null; if (sortCol >= columns.length) sortCol = -1; });

  const show = (v: unknown) => (v == null ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const numOf = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v.trim() !== '' && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(v.trim()) ? Number(v) : NaN);
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const order = $derived.by(() => {
    const idx = rows.map((_, i) => i);
    if (sortCol < 0) return idx;
    const c = sortCol, d = sortDir;
    // A column sorts numerically when every non-null value is a number or a numeric string.
    const nums = rows.map((r) => numOf(r[c]));
    const numeric = rows.every((r, i) => r[c] == null || !Number.isNaN(nums[i]));
    const keys = numeric ? null : rows.map((r) => (r[c] == null ? '' : show(r[c])));
    return idx.sort((a, b) => {
      const x = rows[a][c], y = rows[b][c];
      if (x == null || y == null) return x == null && y == null ? a - b : x == null ? 1 : -1;
      const k = numeric ? nums[a] - nums[b] : collator.compare(keys![a], keys![b]);
      return k ? k * d : a - b;
    });
  });

  // Column widths from the header and a sample of rows, measured in the grid font, clamped.
  let ctx: CanvasRenderingContext2D | null = null;
  const widths = $derived.by(() => {
    ctx ??= document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = '600 13px ' + getComputedStyle(document.body).fontFamily;
    const m = (s: string) => (ctx ? ctx.measureText(s).width : s.length * 7.5);
    return columns.map((col, c) => {
      let w = m(col.name) + 28;
      for (let i = 0; i < Math.min(rows.length, SAMPLE); i++) w = Math.max(w, m(show(rows[i][c]).slice(0, 80)) + 20);
      return Math.round(Math.min(MAXW, Math.max(MINW, w)));
    });
  });
  const numW = $derived(Math.max(44, String(rows.length).length * 8 + 20));
  const tpl = $derived(numW + 'px ' + widths.map((w) => w + 'px').join(' '));
  const width = $derived(numW + widths.reduce((a, b) => a + b, 0));
  const first = $derived(Math.max(0, Math.floor(top / rowHeight) - OVER));
  const last = $derived(Math.min(order.length, Math.ceil((top + height) / rowHeight) + OVER));

  function sortBy(i: number) {
    if (sortCol !== i) { sortCol = i; sortDir = 1; }
    else if (sortDir === 1) sortDir = -1;
    else sortCol = -1;
  }
  function pick(e: MouseEvent) {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-c]');
    if (!el) return;
    sel = { r: Number(el.parentElement!.dataset.r), c: Number(el.dataset.c) };
    scroller.focus({ preventScroll: true });
  }
  // Tooltip only where the text is cut off, set lazily on hover so rendering stays cheap.
  function tip(e: MouseEvent) {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-c]');
    if (!el) return;
    const v = rows[Number(el.parentElement!.dataset.r)]?.[Number(el.dataset.c)];
    el.title = el.scrollWidth > el.clientWidth ? show(v) : '';
  }
  function key(e: KeyboardEvent) {
    if (!sel) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') { const v = rows[sel.r]?.[sel.c]; void navigator.clipboard.writeText(v == null ? '' : show(v)); e.preventDefault(); return; }
    const pos = order.indexOf(sel.r);
    let p = pos, c = sel.c;
    if (e.key === 'ArrowDown') p++; else if (e.key === 'ArrowUp') p--; else if (e.key === 'ArrowLeft') c--; else if (e.key === 'ArrowRight') c++;
    else if (e.key === 'Escape') { sel = null; return; } else return;
    e.preventDefault();
    p = Math.max(0, Math.min(order.length - 1, p)); c = Math.max(0, Math.min(columns.length - 1, c));
    sel = { r: order[p], c };
    // Keep the selected row in view below the sticky header.
    const y = p * rowHeight, view = scroller.clientHeight - 2 * rowHeight;
    if (y < scroller.scrollTop) scroller.scrollTop = y; else if (y > scroller.scrollTop + view) scroller.scrollTop = y - view;
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="dg" bind:this={scroller} bind:clientHeight={height} tabindex="0" onscroll={() => (top = scroller.scrollTop)} onkeydown={key} role="grid" aria-rowcount={rows.length + 1} aria-colcount={columns.length} style="--rh: {rowHeight}px">
  <div class="row head" role="row" style="grid-template-columns: {tpl}; width: {width}px">
    <div class="num" role="columnheader">#</div>
    {#each columns as c, i (i)}
      <button type="button" class="cell hc" class:sorted={sortCol === i} role="columnheader" aria-sort={sortCol === i ? (sortDir > 0 ? 'ascending' : 'descending') : 'none'} title="{c.name}{c.type ? ' (' + c.type + ')' : ''}: click to sort" onclick={() => sortBy(i)}>
        <span class="hn">{c.name}</span>
        {#if sortCol === i}<i class="codicon {sortDir > 0 ? 'codicon-arrow-up' : 'codicon-arrow-down'}" aria-hidden="true"></i>{/if}
      </button>
    {/each}
  </div>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_mouse_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="body" role="rowgroup" style="height: {order.length * rowHeight}px; width: {width}px" onclick={pick} onmouseover={tip}>
    {#each order.slice(first, last) as ri, k (ri)}
      <div class="row" role="row" class:odd={(first + k) % 2 === 1} class:selrow={sel?.r === ri} data-r={ri} style="grid-template-columns: {tpl}; top: {(first + k) * rowHeight}px; width: {width}px">
        <div class="num">{ri + 1}</div>
        {#each columns as _, ci (ci)}{@const v = rows[ri][ci]}<div class="cell" role="gridcell" data-c={ci} class:null={v == null} class:selcell={sel?.r === ri && sel?.c === ci}>{show(v)}</div>{/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .dg { overflow: auto; height: 100%; font-size: 13px; position: relative; contain: strict; outline: none; background: #1e1e1e; color: #cccccc; font-variant-numeric: tabular-nums; }
  .row { display: grid; height: var(--rh); line-height: var(--rh); }
  .body { position: relative; }
  .body .row { position: absolute; left: 0; border-bottom: 1px solid #2b2b2b; box-sizing: border-box; }
  .body .row.odd { background: #222223; }
  .body .row:hover { background: #2a2d2e; }
  .body .row.selrow { background: #37373d; }
  .head { position: sticky; top: 0; z-index: 2; background: #252526; border-bottom: 1px solid #3c3c3c; box-sizing: border-box; color: #e7e7e7; }
  .cell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 10px; box-sizing: border-box; }
  .body .cell:hover { background: rgba(255, 255, 255, .07); }
  .body .cell.selcell { background: #04395e; box-shadow: inset 0 0 0 1px #007fd4; color: #ffffff; }
  .hc { display: flex; align-items: center; gap: 4px; font: inherit; font-weight: 600; text-align: left; background: none; color: inherit; border: none; border-right: 1px solid #333333; cursor: pointer; height: var(--rh); }
  .hc:hover { background: #2a2d2e; }
  .hc .hn { overflow: hidden; text-overflow: ellipsis; }
  .hc .codicon { font-size: 14px; flex: none; color: #3794ff; }
  .num { color: #858585; text-align: right; padding-right: 8px; position: sticky; left: 0; z-index: 1; background: #1e1e1e; box-sizing: border-box; border-right: 1px solid #2b2b2b; }
  .body .row.odd .num { background: #222223; }
  .body .row:hover .num { background: #2a2d2e; }
  .body .row.selrow .num { background: #37373d; color: #cccccc; }
  .head .num { background: #252526; }
  .null { color: #6e6e6e; font-style: italic; }
  .body .cell.selcell.null { color: #9d9d9d; }
</style>
