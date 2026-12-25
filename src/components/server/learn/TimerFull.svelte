<script lang="ts">
  // The timer with its buttons. Two forms, one component:
  //   popover  a 280 px box, opened by the reader from the title bar
  //   brief    a shorter box that opens by itself for a start or a finish. It never takes focus,
  //            has no End, and asks to be folded after 8 s unless the pointer or focus is inside.
  // The placer positions the box, and closes a popover on Esc or a click outside. The main
  // button stays one element through Start, Pause and Continue, and so does End: a second
  // quick press on Pause can only reach Continue.
  import { tick } from 'svelte';
  import { hours } from '../../../lib/hours';
  import TimerIcon from './TimerIcon.svelte';
  import {
    LONGEST_MS, STEP_MS, barInk, countdown, doneOf, hostName, itemIcon, itemInk, itemName, leftOf, openLink,
    percentOf, placeNote, progressWords, wallTime, type TimerSwitches, type TimerView,
  } from './timer-view';

  let {
    timer, now, brief = false, offer = false, switches,
    onstart, onpause, oncontinue, onend, onlength, onclear, onfold, onopenitem, oncopylink, onsync, onswitch, onoffer,
  }: {
    timer: TimerView;
    now: number;                               // the page's one clock; a new value each second
    brief?: boolean;
    offer?: boolean;                           // ask whether to use system notifications
    switches: TimerSwitches;
    onstart: () => void;                       // Start and Start another
    onpause: () => void;
    oncontinue: () => void;
    onend: () => void;
    onlength: (by: number) => void;            // + or - 5 minutes, in ms
    onclear: () => void;                       // the finished timer is put away
    onfold?: () => void;                       // brief only: closed by hand or after 8 s
    onopenitem?: (e: MouseEvent) => void;      // a plain click; preventDefault to open it in the page
    oncopylink: () => void;
    onsync: () => void;
    onswitch: (name: 'popUp' | 'notify', on: boolean) => void;
    onoffer: (yes: boolean) => void;
  } = $props();

  const FOLD_MS = 8000;

  const counting = $derived(timer.state === 'running' || timer.state === 'paused');
  const left = $derived(leftOf(timer, now));
  let field = $state<HTMLInputElement>();
  let refused = $state(false);                 // the typed length is outside the limits: say so, start nothing
  // `40` or `40:00`: whole minutes.
  function typed(at: HTMLInputElement) {
    const ms = 60_000 * Number(/^\s*(\d+)(?::0{0,2})?\s*(?:m|min)?\s*$/i.exec(at.value)?.[1] ?? 0);
    refused = ms < STEP_MS || ms > LONGEST_MS;
    if (refused) return;
    onlength(ms - timer.planned);
    void tick().then(() => { at.value = countdown(leftOf(timer, now)); });
  }
  // Enter keeps what was typed. Esc puts the length back; with nothing typed it closes the form as elsewhere.
  function fieldKey(e: KeyboardEvent & { currentTarget: HTMLInputElement }) {
    const at = e.currentTarget, kept = countdown(leftOf(timer, now));
    if (e.key === 'Enter') at.blur();
    if (e.key !== 'Escape' || (at.value === kept && !refused)) return;
    e.preventDefault();
    at.value = kept;
    refused = false;
    at.select();
  }
  function step(by: number) {
    refused = false;
    onlength(by);
    void tick().then(() => { if (field) field.value = countdown(leftOf(timer, now)); });
  }
  // A click outside closes the form before the field would report its change.
  function leaveField(e: PointerEvent) {
    if (field && e.target !== field && document.activeElement === field) field.blur();
  }
  const link = $derived(openLink(timer));
  const missing = $derived(placeNote(timer));
  const from = $derived(timer.startedOn === null ? '' : `Started on ${hostName(timer.startedOn)}`);
  const main = $derived(
    timer.state === 'running' ? { icon: 'pause' as const, label: 'Pause', go: false, run: onpause }
      : timer.state === 'paused' ? { icon: 'play' as const, label: 'Continue', go: true, run: oncontinue }
        : { icon: 'play' as const, label: timer.state === 'ready' ? 'Start' : 'Start another', go: true, run: onstart },
  );
  const clockLine = $derived(
    timer.state === 'ready' ? `Ends at ${wallTime(now + timer.planned)}`
      : timer.state === 'paused' ? (timer.pausedAt === null ? 'Paused' : `Paused at ${wallTime(timer.pausedAt)}`)
        : timer.start !== null && timer.endsAt !== null ? `${wallTime(timer.start)} - ${wallTime(timer.endsAt)}` : '',
  );

  function plainClick(e: MouseEvent) {
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) onopenitem?.(e);
  }

  let pointerInside = $state(false);
  let focusInside = $state(false);
  $effect(() => {
    if (!brief || pointerInside || focusInside) return;
    const fold = setTimeout(() => onfold?.(), FOLD_MS);
    return () => clearTimeout(fold);
  });

  let menuOpen = $state(false);
  let menu: HTMLDivElement | undefined = $state();
  let menuButton: HTMLButtonElement | undefined = $state();
  const menuRows = () => [...(menu?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];

  async function toggleMenu() {
    menuOpen = !menuOpen;
    if (!menuOpen) return;
    await tick();
    menuRows()[0]?.focus();
  }
  function closeMenu() {
    menuOpen = false;
    menuButton?.focus();
  }
  function menuKey(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();                     // closes the menu only, not the box around it
      closeMenu();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const rows = menuRows();
      const at = rows.indexOf(document.activeElement as HTMLButtonElement);
      rows[(at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
    } else if (e.key === 'Tab') menuOpen = false;
  }
  function outside(e: PointerEvent) {
    const at = e.target as Node;
    if (menuOpen && !menu?.contains(at) && !menuButton?.contains(at)) menuOpen = false;
  }
</script>

<svelte:window onpointerdown={outside} onpointerdowncapture={leaveField} />

{#snippet progress()}
  <div class="bar" role="progressbar" aria-label="Timer" aria-valuemin="0" aria-valuemax="100"
    aria-valuenow={percentOf(timer, now)} aria-valuetext={progressWords(timer, now)}>
    <i style:transform="scaleX({doneOf(timer, now)})"></i>
  </div>
{/snippet}

{#snippet closeButton(label: string, run: () => void)}
  <button type="button" class="icon" title={label} aria-label={label} onclick={run}><TimerIcon name="close" /></button>
{/snippet}

{#snippet switchRow(name: 'popUp' | 'notify', label: string, why: string | null)}
  <button type="button" role="menuitemcheckbox" tabindex="-1" aria-checked={switches[name] && !why} disabled={!!why}
    onclick={() => onswitch(name, !switches[name])}>
    <span class="check">{#if switches[name] && !why}<TimerIcon name="done" size={14} />{/if}</span>
    <span>{label}{#if why}<small>{why}</small>{/if}</span>
  </button>
{/snippet}

<div class="timer" class:brief class:paused={timer.state === 'paused'}
  style:--ink={itemInk(timer)} style:--bar={barInk(timer)} role={brief ? 'group' : 'dialog'} aria-label="Timer"
  onpointerenter={() => (pointerInside = true)} onpointerleave={() => (pointerInside = false)}
  onfocusin={() => (focusInside = true)}
  onfocusout={(e) => (focusInside = e.currentTarget.contains(e.relatedTarget as Node | null))}>
  {#if brief && timer.state !== 'finished'}
    <div class="from"><span role="status">{from || 'Timer started'}</span>{@render closeButton('Fold into the title bar', () => onfold?.())}</div>
  {/if}

  <div class="item">
    <span class="mark"><TimerIcon name={itemIcon(timer)} /></span>
    <span class="name" title={itemName(timer)}>{itemName(timer)}</span>
    {#if brief && counting}
      <span class="time" aria-hidden="true">{countdown(left)}</span>
      <span class="percent">{percentOf(timer, now)}%</span>
    {:else}
      <span class="tools">
        {#if link}
          <a class="icon" href={link.href} title={link.label} aria-label={link.label} onclick={plainClick}
            target={link.away ? '_blank' : undefined} rel={link.away ? 'noopener' : undefined}><TimerIcon name="open" /></a>
        {/if}
        {#if timer.state === 'finished'}
          {@render closeButton('Close', onclear)}
        {:else if !brief}
          <button bind:this={menuButton} type="button" class="icon" title="More" aria-label="More"
            aria-haspopup="menu" aria-expanded={menuOpen} onclick={toggleMenu}><TimerIcon name="more" /></button>
        {/if}
      </span>
    {/if}
    {#if menuOpen}
      <div bind:this={menu} class="menu" role="menu" tabindex="-1" aria-label="Timer" onkeydown={menuKey}>
        {#if link}
          <button type="button" role="menuitem" tabindex="-1" onclick={() => { closeMenu(); oncopylink(); }}><span class="check"></span>Copy link</button>
        {/if}
        {@render switchRow('popUp', 'Open when a timer starts or finishes elsewhere', null)}
        {@render switchRow('notify', 'System notification', switches.notifyOff)}
      </div>
    {/if}
  </div>

  {#if timer.state === 'finished'}
    <div class="message" role="status"><span class="tick"><TimerIcon name="done" /></span>{hours(timer.logged) || 'No time'} logged</div>
  {:else if brief}
    {@render progress()}
  {:else}
    <div class="clock">
      <button type="button" class="icon" title="Take off 5 minutes" aria-label="Take off 5 minutes"
        disabled={!timer.connected || left <= STEP_MS} onclick={() => step(-STEP_MS)}><TimerIcon name="minus" /></button>
      {#if timer.state === 'ready'}
        <input bind:this={field} class="time" type="text" aria-invalid={refused} inputmode="numeric" autocomplete="off" maxlength="7" aria-label="Length in minutes"
          title="Type a length, {STEP_MS / 60_000} to {LONGEST_MS / 60_000} minutes" value={countdown(left)} disabled={!timer.connected}
          onfocus={(e) => e.currentTarget.select()} onchange={(e) => typed(e.currentTarget)}
          onkeydown={fieldKey} />
      {:else}<span class="time" aria-hidden="true">{countdown(left)}</span>{/if}
      <button type="button" class="icon" title="Add 5 minutes" aria-label="Add 5 minutes"
        disabled={!timer.connected || timer.planned + STEP_MS > LONGEST_MS} onclick={() => step(STEP_MS)}><TimerIcon name="plus" /></button>
    </div>
    {#if refused && timer.state === 'ready'}<div class="when refused" role="alert">Type {STEP_MS / 60_000} to {LONGEST_MS / 60_000} minutes</div>
    {:else}<div class="when">{clockLine}</div>{/if}
    {#if counting}
      <div class="progress">{@render progress()}<span>{percentOf(timer, now)}%</span></div>
    {:else}
      <div class="gap"></div>
    {/if}
  {/if}

  {#if from && !brief && timer.state !== 'ready'}<div class="note">{from}</div>{/if}
  {#if !timer.synced}<div class="note"><span class="ring"></span>Saved on this host, not synced yet</div>{/if}
  {#if !timer.connected}<div class="note" role="status">Not connected</div>{/if}
  {#if missing}
    <div class="note"><span>{missing}</span>
      {#if timer.item?.place.at === 'coming'}<button type="button" disabled={!timer.connected} onclick={onsync}>Sync now</button>{/if}
    </div>
  {/if}
  <div class="actions">
    {#if brief && counting && link}
      <a class="action" href={link.href} title={link.label} aria-label={link.label} onclick={plainClick}
        target={link.away ? '_blank' : undefined} rel={link.away ? 'noopener' : undefined}><TimerIcon name="open" size={14} />Open</a>
    {/if}
    <button type="button" class="action" class:go={main.go} disabled={!timer.connected || (refused && timer.state === 'ready')} onclick={() => main.run()}>
      <TimerIcon name={main.icon} size={14} />{main.label}
    </button>
    {#if counting && !brief}
      <button type="button" class="action end" class:quiet={timer.state === 'running'} disabled={!timer.connected}
        onclick={onend}><TimerIcon name="end" size={14} />End</button>
    {/if}
  </div>

  <!-- Last, so that the buttons stay put when it comes and goes. -->
  {#if offer}
    <div class="note offer"><span>Notify me when this tab is hidden</span>
      <button type="button" onclick={() => onoffer(true)}>Turn on</button>
      <button type="button" onclick={() => onoffer(false)}>Not now</button>
    </div>
  {/if}
</div>

<style>
  .timer {
    box-sizing: border-box; display: flex; flex-direction: column; padding: 10px 12px 12px; color: var(--fg, #d0d0d0); font-size: 13px; line-height: 1.4;
    width: 280px; border: 1px solid #454545; border-radius: 4px; background: #252526;
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.55);
  }
  .timer.brief { padding: 8px 10px 10px; font-size: 12px; }
  button, a { color: inherit; font: inherit; text-decoration: none; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  :is(button, a):focus-visible { outline: 1px solid var(--focus, #007fd4); outline-offset: 1px; }

  .from { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: var(--dim, #a0a0a0); font-size: 11px; }
  .from span, .note span { min-width: 0; overflow-wrap: anywhere; }
  .item { position: relative; display: flex; align-items: center; gap: 7px; min-height: 24px; }
  .mark { color: var(--ink); }
  .name {
    flex: 1; min-width: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2;
    overflow: hidden; overflow-wrap: anywhere; font-weight: 600; line-height: 1.3;
  }
  .brief .name { -webkit-line-clamp: 1; line-clamp: 1; }
  .item .time { color: #fff; font-weight: 600; font-variant-numeric: tabular-nums; }
  .percent { color: var(--dim, #a0a0a0); font-variant-numeric: tabular-nums; }
  .tools { display: flex; gap: 2px; }
  .icon {
    display: grid; place-items: center; flex: none; width: 24px; height: 24px; padding: 0; border: 0;
    border-radius: 4px; background: none; color: var(--dim, #a0a0a0);
  }
  .icon:hover:not(:disabled) { background: #444; color: var(--fg, #d0d0d0); }

  .clock { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 10px; }
  .clock .time { color: #fff; font-size: 44px; line-height: 48px; font-weight: 400; letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
  .clock input.time { box-sizing: border-box; width: 150px; padding: 0; border: 0; border-bottom: 1px solid transparent; background: none; font-family: inherit; text-align: center; }
  .clock input.time:hover { border-bottom-color: var(--edge, #757a80); }
  .clock input.time:focus { outline: none; border-bottom-color: var(--focus, #007fd4); }
  .clock .icon { width: 28px; height: 28px; color: var(--accent, #58a6ff); }
  .when { color: var(--dim, #a0a0a0); font-size: 12px; text-align: center; font-variant-numeric: tabular-nums; }
  .when.refused { color: var(--err, #f48771); }
  .progress { display: flex; align-items: center; gap: 8px; margin: 12px 0; color: var(--dim, #a0a0a0); font-size: 12px; font-variant-numeric: tabular-nums; }
  .progress span { min-width: 30px; text-align: right; }
  .gap { height: 12px; }
  .bar { flex: 1; height: 4px; overflow: hidden; border-radius: 2px; background: #ffffff1f; }
  .brief .bar { flex: none; margin: 8px 0; }
  .bar i { display: block; height: 100%; background: var(--bar); transform-origin: left; transition: transform 1s linear; }
  .paused .bar i { background: var(--edge, #757a80); transition: none; }
  .message { display: flex; align-items: center; gap: 8px; margin: 12px 0; font-size: 14px; }
  .tick { color: var(--ok, #89d185); }

  .note { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; color: var(--dim, #a0a0a0); font-size: 11px; }
  .note button { flex: none; padding: 0; border: 0; background: none; color: var(--accent, #58a6ff); }
  .offer { flex-wrap: wrap; gap: 2px 14px; margin: 10px 0 0; }
  .offer span { flex: 1 0 100%; }
  .ring { flex: none; box-sizing: border-box; width: 6px; height: 6px; border: 1.5px solid var(--warn, #cca700); border-radius: 50%; }

  .actions { display: flex; gap: 6px; }
  .action {
    box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 6px; flex: 1; height: 28px;
    padding: 0 6px; border: 1px solid var(--edge, #757a80); border-radius: 4px; background: var(--ctl, #2a2c2e); white-space: nowrap;
  }
  .action:hover:not(:disabled) { border-color: var(--accent, #58a6ff); }
  .action.go { border-color: #a85500; background: #a85500; color: #fff; }
  .action.go:hover:not(:disabled) { border-color: var(--accent, #58a6ff); }
  .action.end { flex: 0 0 84px; margin-left: 6px; }
  .action.quiet { border-color: transparent; background: none; color: var(--dim, #a0a0a0); }
  .action.quiet:hover:not(:disabled) { background: #444; color: var(--fg, #d0d0d0); border-color: transparent; }

  .menu {
    position: absolute; top: calc(100% + 2px); right: 0; z-index: 1; box-sizing: border-box; width: 236px; padding: 4px;
    border: 1px solid #454545; border-radius: 4px; background: #252526; box-shadow: 0 4px 14px rgb(0 0 0 / 0.55); font-size: 12px;
  }
  .menu button {
    display: flex; align-items: flex-start; gap: 6px; width: 100%; padding: 4px 6px; border: 0; border-radius: 3px;
    background: none; text-align: left;
  }
  .menu button:is(:hover, :focus-visible):not(:disabled) { background: #444; }
  .menu small { display: block; font-size: 11px; }
  .check { flex: none; width: 14px; height: 17px; display: grid; place-items: center; color: var(--ok, #89d185); }

  @media (prefers-reduced-motion: no-preference) {
    .timer { animation: timer-in 160ms ease-out; }
    @keyframes timer-in { from { opacity: 0; transform: translateY(-4px); } }
  }
  @media (prefers-reduced-motion: reduce) { .bar i { transition: none; } }
</style>
