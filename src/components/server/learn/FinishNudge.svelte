<script lang="ts">
  // The sign that a timer ran to its end: a green frame around the window and one small lift.
  // Mount it to play it once; it asks to be unmounted through `ondone`. Whether to play at all
  // (once per timer, not when the finish is old, not in a hidden tab) is the caller's decision.
  // Mount it outside `target`: a moving parent would carry the frame along with it.
  import { onMount } from 'svelte';

  let { target, ondone }: { target: HTMLElement | null; ondone: () => void } = $props();

  const LIFT_MS = 600;
  const FRAME_MS = 1200;
  let showing = $state(false);

  // The grader's shake moves the same element, so it goes first.
  async function otherMotion() {
    const running = (target?.getAnimations() ?? []).filter((a) => a.playState === 'running'
      && a.effect?.getComputedTiming().endTime !== Infinity);
    await Promise.allSettled(running.map((a) => a.finished));
  }

  onMount(() => {
    let gone = false;
    let lift: Animation | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void otherMotion().then(() => {
      if (gone) return;
      showing = true;
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        lift = target?.animate(
          [{ transform: 'translateY(0)' }, { transform: 'translateY(-6px)', offset: 0.35 }, { transform: 'translateY(0)' }]
            .map((frame) => ({ ...frame, easing: 'cubic-bezier(.2,.8,.3,1)' })),
          { duration: LIFT_MS },
        );
      }
      timer = setTimeout(() => { showing = false; ondone(); }, FRAME_MS);
    });
    return () => { gone = true; clearTimeout(timer); lift?.cancel(); };
  });
</script>

{#if showing}<div class="finish-frame" aria-hidden="true"></div>{/if}

<style>
  .finish-frame {
    position: fixed; inset: 0; z-index: 2000; pointer-events: none;
    box-shadow: inset 0 0 0 3px #89d185, inset 0 0 48px #89d18540;
    animation: finish-frame 1200ms ease-out both;
  }
  @keyframes finish-frame { 0% { opacity: 0; } 12%, 60% { opacity: 1; } 100% { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) { .finish-frame { animation: none; } }
</style>
