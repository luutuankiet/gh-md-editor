<script lang="ts" module>
  // A prerequisite that names an exercise this page knows about.
  export type PrereqLink = { title: string; done: boolean; open?: () => void; href?: string };
</script>

<script lang="ts">
  // The lesson part of one exercise row: the principle line and the chips, and
  // an About toggle with the rest of `.grade/lesson.json`. Only rendered for a
  // row that has a lesson; a row without one keeps its old markup.
  import { DIFFICULTY, repoHref, skillOf, type Lesson } from '../../lib/lesson';

  let { lesson, fallback = '', created = null, prereq }: {
    lesson: Lesson;
    // The concept line from task.md, shown when there is no principle.
    fallback?: string;
    // When the file gives no date: the folder's creation time, if known.
    created?: string | null;
    prereq?: (ref: string) => PrereqLink | null;
  } = $props();

  const line = $derived(lesson.principle ?? fallback);
  const o = $derived(lesson.origin ?? {});
  const date = $derived(o.createdAt ?? (created ? created.slice(0, 10) : ''));
  const href = $derived(o.repo ? repoHref(o.repo) : null);
  const from = $derived(!!(o.project || o.client || o.repo || date));
  const about = $derived(!!(lesson.principle || lesson.pattern || from || o.story || lesson.prerequisites?.length || lesson.skills?.length));
</script>

{#if line}<small class="concept" title={line}>{line}</small>{/if}
<span class="meta">
  {#if lesson.difficulty}<span class="chip lvl {lesson.difficulty}" title={DIFFICULTY[lesson.difficulty]}>{lesson.difficulty}</span>{/if}
  {#if lesson.minutes}<span class="chip">{lesson.minutes} min</span>{/if}
  {#each lesson.tags ?? [] as tag (tag)}<span class="chip tag">{tag}</span>{/each}
  {#if about}
    <details class="about">
      <summary>About</summary>
      <dl>
        {#if lesson.principle}<dt>Principle</dt><dd>{lesson.principle}</dd>{/if}
        {#if lesson.pattern}<dt>Pattern</dt><dd>{lesson.pattern}</dd>{/if}
        {#if from}
          <dt>From</dt>
          <dd>
            {[o.project, o.client].filter(Boolean).join(', ')}{#if o.repo}{o.project || o.client ? ', ' : ''}{#if href}<a href={href} target="_blank" rel="noopener noreferrer">{o.repo}</a>{:else}{o.repo}{/if}{/if}{#if date}{o.project || o.client || o.repo ? ', ' : ''}created {date}{/if}
          </dd>
        {/if}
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
        {#if lesson.skills?.length}
          <dt>Skills</dt>
          <dd class="list">
            {#each lesson.skills as id (id)}
              {@const s = skillOf(id)}
              <span class="chip" title={s.blurb ?? id}>{s.title}</span>
            {/each}
          </dd>
        {/if}
      </dl>
    </details>
  {/if}
</span>

<style>
  .concept { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; color: var(--dim, #a0a0a0); font-size: 12px; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 3px; font-size: 11px; }
  .chip { display: inline-block; padding: 0 6px; border: 1px solid var(--line, #383838); border-radius: 8px; color: var(--dim, #a0a0a0); line-height: 16px; white-space: nowrap; }
  .chip.tag { border-style: dashed; }
  .lvl.intro { border-color: #3fb950; color: #3fb950; } .lvl.core { border-color: var(--accent, #58a6ff); color: var(--accent, #58a6ff); } .lvl.stretch { border-color: var(--warm, #e58520); color: var(--warm, #e58520); }
  .about { display: contents; }
  .about summary { cursor: pointer; color: var(--accent, #58a6ff); padding: 0 4px; border-radius: 4px; list-style: none; }
  .about summary::-webkit-details-marker { display: none; }
  .about summary::before { content: '▸ '; } .about[open] summary::before { content: '▾ '; }
  .about summary:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
  dl { flex-basis: 100%; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 3px 12px; margin: 6px 0 2px; padding: 8px 10px; border: 1px solid var(--line, #383838); border-radius: 6px; background: #181818; font-size: 12px; }
  dt { color: var(--dim, #a0a0a0); } dd { margin: 0; color: var(--fg, #d0d0d0); overflow-wrap: anywhere; }
  .list { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .ok { color: #3fb950; }
  a, .link { color: var(--accent, #58a6ff); }
  .link { font: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline; }
  .link:focus-visible { outline: 2px solid var(--accent, #58a6ff); outline-offset: 1px; }
</style>
