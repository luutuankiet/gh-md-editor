<script lang="ts">
  // The sign that a timer ran to its end: a green frame around the window that beats twice, with two lifts.
  // A thin frame then stays until the reader moves the pointer, clicks or types in this tab.
  // Mount it to play it once; it asks to be unmounted through `ondone`. Whether to play at all
  // (once per timer, not when the finish is old, not in a hidden tab) is the caller's decision.
  // Mount it outside `target`: a moving parent would carry the frame along with it.
  import { onMount } from 'svelte';

  import { readerActed } from '../../../lib/timer-ping';

  let { target, ondone }: { target: HTMLElement | null; ondone: () => void } = $props();

  const LIFT_MS = 600;
  const BEATS = 2;
  const FRAME_MS = 2400;                       // both beats; the thin frame may go only after this
  let showing = $state(false);

  // The grader's shake moves the same element, so it goes first.
  async function otherMotion() {
    const running = (target?.getAnimations() ?? []).filter((a) => a.playState === 'running'
      && a.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(running.map((a) => a.finished));
  }

  onMount(() => {
    let gone = false;
    const SEEN = ['pointermove', 'pointerdown', 'keydown'];
    const quiet = () => { for (const e of SEEN) window.removeEventListener(e, end, true); };
    const end = (e: Event) => { if (!readerActed(e)) return; quiet(); showing = false; ondone(); };
    let lift: Animation | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void otherMotion().then(() => {
      if (gone) return;
      showing = true;
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        lift = target?.animate(
          [{ transform: 'translateY(0)' }, { transform: 'translateY(-10px)', offset: 0.35 }, { transform: 'translateY(0)' }]
            .map((frame) => ({ ...frame, easing: 'cubic-bezier(.2,.8,.3,1)' })),
          { duration: LIFT_MS, iterations: BEATS },
        );
      }
      timer = setTimeout(() => { for (const e of SEEN) window.addEventListener(e, end, true); }, FRAME_MS);
    });
    return () => { gone = true; clearTimeout(timer); quiet(); lift?.cancel(); };
  });
</script>

{#if showing}<div class="finish-frame" aria-hidden="true"></div>{/if}

<style>
  .finish-frame {
    position: fixed; inset: 0; z-index: 2000; pointer-events: none;
    box-shadow: inset 0 0 0 3px #89d185, inset 0 0 48px #89d18540;
    animation: finish-frame 1200ms ease-out 2 both;
  }
  @keyframes finish-frame { 0%, 100% { opacity: 0.45; } 12%, 60% { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .finish-frame { animation: none; } }
</style>
