<script module lang="ts">
  // The timer's icons: grid 16, line 1.5, in the colour of the text around them.
  // Line shapes are objects and actions; filled shapes run the clock.
  const SHAPES = {
    'area': '<path d="M8.00 1.95L13.24 4.97L13.24 11.02L8.00 14.05L2.76 11.03L2.76 4.97Z"/>',
    'break': '<path d="M2.75 6.25h8.5v4a3 3 0 0 1-3 3h-2.5a3 3 0 0 1-3-3ZM11.25 7.25h.75a1.75 1.75 0 0 1 0 3.5h-.85M5.25 1.75v2M8.75 1.75v2"/>',
    'change': '<path d="M2.75 5.25h10M10 2.5l2.75 2.75L10 8M13.25 10.75h-10M6 8l-2.75 2.75L6 13.5"/>',
    'close': '<path d="m4 4 8 8M12 4l-8 8"/>',
    'domain': '<rect x="2.5" y="2.5" width="11" height="11" rx="1.93"/>',
    'done': '<path d="m3 8.5 3.25 3.25L13 4.75"/>',
    'end': '<rect fill="currentColor" stroke="none" x="4" y="4" width="8" height="8" rx="1"/>',
    'exercise-set': '<path d="M6 4.25 10.75 12.75H1.25Z"/><path d="M9.25 3.25 14.75 12.75H13.25"/>',
    'exercise': '<path d="M8.00 3.00L13.72 12.90L2.28 12.90Z"/>',
    'focus-session': '<path d="M2.25 5.25v-3h3M10.75 2.25h3v3M13.75 10.75v3h-3M5.25 13.75h-3v-3"/><circle cx="8" cy="8" r="2" fill="currentColor" stroke="none"/>',
    'minus': '<path d="M3 8h10"/>',
    'more': '<circle fill="currentColor" stroke="none" cx="3.25" cy="8" r="1.25"/><circle fill="currentColor" stroke="none" cx="8" cy="8" r="1.25"/><circle fill="currentColor" stroke="none" cx="12.75" cy="8" r="1.25"/>',
    'not-assigned': '<circle cx="8" cy="8" r="5.5" stroke-dasharray="2.6 1.72" stroke-linecap="butt"/>',
    'open': '<path d="M6.5 3.25H3.25v9.5h9.5V9.5M9.25 2.75h4v4M13 3 7.5 8.5"/>',
    'pause': '<rect fill="currentColor" stroke="none" x="4" y="3" width="3" height="10" rx=".75"/><rect fill="currentColor" stroke="none" x="9" y="3" width="3" height="10" rx=".75"/>',
    'play': '<path fill="currentColor" stroke="none" d="M4.5 3.2v9.6a.7.7 0 0 0 1.07.6l7.5-4.8a.7.7 0 0 0 0-1.2l-7.5-4.8a.7.7 0 0 0-1.07.6Z"/>',
    'plus': '<path d="M3 8h10M8 3v10"/>',
    'roadmap': '<circle cx="3.75" cy="12.25" r="2"/><circle cx="12.25" cy="3.75" r="2"/><path d="M5.75 12.25H10a2.125 2.125 0 0 0 0-4.25H6a2.125 2.125 0 0 1 0-4.25h4.25"/>',
    'skill': '<path d="M8.00 1.95L14.05 8.00L8.00 14.05L1.95 8.00Z"/>',
    'timer': '<circle cx="8" cy="9" r="5.25"/><path d="M8 9V6M6.25 1.75h3.5"/>',
    'topic': '<circle cx="8" cy="8" r="5.5"/>',
  } as const;
  export type TimerIconName = keyof typeof SHAPES;
</script>

<script lang="ts">
  // Always decoration: the button or the text beside it carries the words.
  let { name, size = 16 }: { name: TimerIconName; size?: number } = $props();
</script>

<svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" stroke-width="1.5"
  stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{@html SHAPES[name]}</svg>

<style>
  svg { display: block; flex: none; }
</style>
