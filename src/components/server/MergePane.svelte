<script lang="ts">
  import { untrack } from 'svelte';
  import { EditorView, lineNumbers } from '@codemirror/view';
  import { EditorState, Compartment } from '@codemirror/state';
  import { grammarFor } from '../../lib/lang-detect';
  import { monokaiCodeBundle } from '../../lib/monokai-dimmed';
  import { overviewRuler } from '../../lib/cm-overview-ruler';
  import { occurrenceHighlight } from '../../lib/editor-prefs';
  import { mergeDecorations, mergeTheme } from '../../lib/cm-merge-editor';
  import type { DecoInput } from '../../lib/cm-merge-editor';

  // A read-only reference pane of the merge tab. It only draws: where to
  // scroll and what to align against is decided by the tab, which sees every
  // pane at once.
  let {
    text,
    filename,
    wrap = false,
    deco = { regions: [] },
    onview = undefined,
    onscroll = undefined,
  }: {
    text: string;
    filename: string;
    wrap?: boolean;
    deco?: DecoInput;
    onview?: (v: EditorView | null) => void;
    onscroll?: (v: EditorView) => void;
  } = $props();

  let host: HTMLDivElement;
  let view = $state<EditorView | null>(null);

  const langCompartment = new Compartment();
  const wrapCompartment = new Compartment();
  const decoCompartment = new Compartment();

  // Zero reactive reads: every dependency is untracked, so this runs once and
  // never restacks a second EditorView on top of the first.
  $effect(() => {
    const v = new EditorView({
      state: EditorState.create({
        doc: untrack(() => text),
        extensions: [
          overviewRuler(),
          occurrenceHighlight(),
          lineNumbers(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          monokaiCodeBundle,
          langCompartment.of([]),
          wrapCompartment.of(untrack(() => wrap) ? EditorView.lineWrapping : []),
          decoCompartment.of([]),
          mergeTheme,
          EditorView.theme({
            '&': { height: '100%' },
            '.cm-scroller': { fontFamily: "var(--gmd-editor-font-family, ui-monospace, 'SF Mono', Menlo, monospace)", fontSize: 'var(--gmd-editor-font-size, 12px)', lineHeight: 'var(--gmd-editor-line-height, 1.5)' },
          }),
        ],
      }),
      parent: host,
    });
    view = v;
    untrack(() => onview?.(v));
    const scroller = v.scrollDOM;
    const relay = () => untrack(() => onscroll?.(v));
    scroller.addEventListener('scroll', relay, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', relay);
      untrack(() => onview?.(null));
      v.destroy();
      view = null;
    };
  });

  $effect(() => {
    const t = text;
    const v = view;
    if (!v) return;
    if (untrack(() => v.state.doc.toString()) === t) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: t } });
  });

  $effect(() => {
    const name = filename;
    const v = view;
    if (!v) return;
    let live = true;
    void grammarFor(name).then((ext) => {
      if (live && view) view.dispatch({ effects: langCompartment.reconfigure(ext) });
    });
    return () => { live = false; };
  });

  $effect(() => {
    const w = wrap;
    const v = view;
    if (!v) return;
    v.dispatch({ effects: wrapCompartment.reconfigure(w ? EditorView.lineWrapping : []) });
  });

  // Rebuilt whenever the tab hands over a new input; the text effect above
  // runs first, so the offsets always refer to the current document.
  $effect(() => {
    const d = deco;
    const v = view;
    void text;
    if (!v) return;
    v.dispatch({ effects: decoCompartment.reconfigure(EditorView.decorations.of(mergeDecorations(v.state.doc, d))) });
  });
</script>

<div class="cmhost" bind:this={host}></div>

<style>
  .cmhost {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
</style>
