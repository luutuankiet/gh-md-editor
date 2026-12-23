<script lang="ts">
  // Shown when the browser refused to copy: the link, selected, ready for Ctrl+C.
  let { link }: { link: string } = $props();
  const pick = (el: HTMLInputElement) => { el.focus(); el.select(); };
</script>

<label>The browser did not allow copying. Copy this link yourself:
  <input readonly value={link} use:pick onfocus={(e) => e.currentTarget.select()} />
</label>

<style>
  label { display: block; margin: 8px 0; }
  input { box-sizing: border-box; width: 100%; margin-top: 4px; padding: 4px 8px; font: inherit; color: inherit; background: transparent; border: 1px solid #757a80; border-radius: 4px; }
</style>
