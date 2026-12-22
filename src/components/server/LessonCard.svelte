<script lang="ts" module>
  // A prerequisite that names an exercise this page knows about.
  export type PrereqLink = { title: string; done: boolean; open?: () => void; href?: string };
</script>

<script lang="ts">
  // The lesson part of one exercise row, open by default so the learner sees
  // where an exercise came from without a click:
  //   1. pattern (the memorable name), 2. principle, 3. origin line
  //   (project, repo link, created date), 4. tag, skill and node chips.
  // Story, prerequisites and the difficulty text sit behind a More toggle,
  // open from the start when `detail` is 'full'.
  //
  //   <LessonCard lesson={l} fallback="concept line" onTag={(t) => ...} activeTags={['sql']} />
  import { DIFFICULTY, repoHref, skillOf, type Lesson } from '../../lib/lesson';

  let { lesson, fallback = '', shown = '', created = null, prereq, onTag, activeTags = [], detail = 'compact' }: {
    lesson: Lesson;
    // The concept line from task.md, shown when there is no principle.
    fallback?: string;
    // Text the row already prints above the card; the same line is not repeated.
    shown?: string;
    // When the file gives no date: the folder's creation time, if known.
    created?: string | null;
    prereq?: (ref: string) => PrereqLink | null;
    // Tag chips become buttons that call this; without it they are plain chips.
    onTag?: (tag: string) => void;
    // Tags currently picked in the filter, drawn as pressed.
    activeTags?: string[];
    detail?: 'compact' | 'full';
  } = $props();

  const line = $derived(lesson.principle ?? fallback);
  const o = $derived(lesson.origin ?? {});
  const date = $derived(o.createdAt ?? (created ? created.slice(0, 10) : ''));
  const href = $derived(o.repo ? repoHref(o.repo) : null);
  const from = $derived(!!(o.project || o.client || o.repo || date));
  const more = $derived(!!(o.story || lesson.prerequisites?.length || lesson.difficulty || lesson.buildsOn?.length));
  let open = $state<boolean | null>(null);
  const isOpen = $derived(open ?? detail === 'full');
</script>

<div class="lesson">
  {#if lesson.pattern}<div class="pattern" title="Pattern"><i class="codicon codicon-symbol-structure" aria-hidden="true"></i> {lesson.pattern}</div>{/if}
  {#if line && line !== shown}<div class="principle" title={line}>{line}</div>{/if}
  {#if from}
    <div class="origin">
      <i class="codicon codicon-history" aria-hidden="true"></i>
      <span>From {[o.project, o.client].filter(Boolean).join(', ')}{#if o.repo}{o.project || o.client ? ', ' : ''}{#if href}<a href={href} target="_blank" rel="noopener noreferrer">{o.repo}</a>{:else}{o.repo}{/if}{/if}{#if date}{o.project || o.client || o.repo ? ', ' : ''}created {date}{/if}</span>
    </div>
  {/if}
  <div class="chips">
    {#if lesson.minutes}<span class="chip"><i class="codicon codicon-watch" aria-hidden="true"></i> {lesson.minutes} min</span>{/if}
    {#each lesson.tags ?? [] as tag (tag)}
      {#if onTag}<button type="button" class="chip tag" aria-pressed={activeTags.includes(tag)} title="Show only exercises tagged {tag}" onclick={() => onTag(tag)}><i class="codicon codicon-tag" aria-hidden="true"></i>{tag}</button>
      {:else}<span class="chip tag"><i class="codicon codicon-tag" aria-hidden="true"></i>{tag}</span>{/if}
    {/each}
    {#each lesson.skills ?? [] as id (id)}
      {@const s = skillOf(id)}
      <span class="chip skill" title={s.blurb ?? id}>{s.title}</span>
    {/each}
    {#each lesson.nodes ?? [] as id (id)}<span class="chip node" title="Roadmap topic this exercise counts toward">{id}</span>{/each}
    {#if more}
      <button type="button" class="moreBtn" aria-expanded={isOpen} onclick={() => (open = !isOpen)}>
        <i class="codicon codicon-chevron-{isOpen ? 'up' : 'down'}" aria-hidden="true"></i>{isOpen ? 'Less' : 'More'}
      </button>
    {/if}
  </div>
  {#if more && isOpen}
    <dl>
      {#if lesson.difficulty}<dt>Level</dt><dd>{lesson.difficulty}: {DIFFICULTY[lesson.difficulty]}</dd>{/if}
      {#if o.story}<dt>How it came about</dt><dd>{o.story}</dd>{/if}
      {#if lesson.prerequisites?.length}
        <dt>Before this</dt>
        <dd class="list">
          {#each lesson.prerequisites as ref, n (n)}
            {@const p = prereq?.(ref)}
            <span>
              {#if p?.done}<span class="ok" role="img" aria-label="done" title="Done">✓</span>{/if}
              {#if p?.open}<button type="button" class="link" title="Open {ref}" onclick={p.open}>{p.title}</button>
              {:else if p?.href}<a href={p.href} target="_blank" rel="noopener noreferrer" title="Opens in a new tab">{p.title} ↗</a>
              {:else}{p?.title ?? ref}{/if}
            </span>
          {/each}
        </dd>
      {/if}
      {#if lesson.buildsOn?.length}<dt>Builds on</dt><dd class="list">{#each lesson.buildsOn as id (id)}<span class="chip node">{id}</span>{/each}</dd>{/if}
    </dl>
  {/if}
</div>

<style>
  .lesson { display: flex; flex-direction: column; gap: 2px; margin-top: 2px; font-size: 12px; min-width: 0; }
  .pattern { color: var(--fg, #d0d0d0); font-weight: 600; overflow-wrap: anywhere; }
  .pattern .codicon, .origin .codicon { font-size: 12px; color: var(--dim, #a0a0a0); vertical-align: -2px; }
  .principle { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; color: var(--dim, #a0a0a0); }
  .origin { color: var(--dim, #a0a0a0); overflow-wrap: anywhere; display: flex; gap: 4px; align-items: baseline; }
  .chips { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 2px; font-size: 11px; }
  .chip { display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; border: 1px solid var(--line, #383838); border-radius: 8px; color: var(--dim, #a0a0a0); line-height: 16px; white-space: nowrap; font: inherit; background: none; }
  .chip .codicon { font-size: 11px; }
  .chip.tag { border-style: dashed; }
  button.chip { cursor: pointer; }
  button.chip:hover { border-color: var(--accent, #58a6ff); color: var(--fg, #d0d0d0); }
  button.chip[aria-pressed='true'] { border-style: solid; border-color: var(--accent, #58a6ff); color: var(--accent, #58a6ff); }
  .chip.node { font-family: var(--mono, monospace); }
  .moreBtn { display: inline-flex; align-items: center; gap: 2px; font: inherit; background: none; border: 0; padding: 0 4px; color: var(--accent, #58a6ff); cursor: pointer; }
  .moreBtn .codicon { font-size: 12px; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 3px 12px; margin: 6px 0 2px; padding: 8px 10px; border: 1px solid var(--line, #383838); border-radius: 6px; background: #181818; }
  dt { color: var(--dim, #a0a0a0); } dd { margin: 0; color: var(--fg, #d0d0d0); overflow-wrap: anywhere; }
  .list { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .ok { color: #3fb950; }
  a, .link { color: var(--accent, #58a6ff); }
  .link { font: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; }
  :is(.link, .moreBtn, button.chip):focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
