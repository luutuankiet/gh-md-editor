// The prompts the page copies for an agent, each opening with the skill to
// invoke: exercisePrompt (practice: build exercises for one node) and
// coachPrompt (plan: where you stand, what next, change the roadmap), plus
// SKILL_GUIDE, the one-line "which skill when" list. Shared by the
// page (imported from src/), the brief route and `gh-md-editor brief --node <id>
// --prompt`, so all three give the same text. Plain JS with no imports so the
// browser bundle and the unbundled server can both load it; types sit in
// exercise-prompt.d.mts.
//
// Input is the `node` block of the brief's JSON answer
// (`GET /api/learner/brief?node=<id>&format=json` → .node).

// Which skill to invoke for what; the page shows it beside the copy buttons.
export const SKILL_GUIDE = [
  { skill: 'roadmap-coach', when: "Plan: where you stand, what to learn next, add or change roadmap topics, today's check-in." },
  { skill: 'teach-ide', when: 'Practice: build new exercises for one topic you want to strengthen.' },
];

const MAX_EXISTING = 8;
const MAX_NEIGHBOURS = 8;

const stateWord = (n) => `${n.state ?? 'new'}${n.passes ? `, ${n.passes} pass${n.passes === 1 ? '' : 'es'}` : ''}`;

// node: {id, title, about, state, tags, roadmap: {id, title}, prereqs, leadsTo,
// exercises: [{ref, host, path, readme, archived, pattern, difficulty, state}],
// folder} → the prompt text.
export function exercisePrompt(node) {
  const existing = (node.exercises ?? []).slice(0, MAX_EXISTING);
  const lines = [
    `Use the teach-ide skill to build exercises for ${node.title ?? node.id} (${node.id}).`,
    `Make ${existing.length ? 'another' : 'an'} exercise of 2 to 4 steps for the roadmap node \`${node.id}\`.`,
    '',
    `Node: ${node.title ?? node.id} (\`${node.id}\`), roadmap "${node.roadmap?.title ?? node.roadmap?.id ?? '?'}".`,
  ];
  if (node.about) lines.push(`About: ${node.about}`);
  if (node.tags?.length) lines.push(`Tags: ${node.tags.join(', ')}`);
  lines.push(`Learner state on this node: ${stateWord(node)}.`);

  const neighbours = (title, list) => {
    if (!list?.length) return;
    lines.push('', title);
    for (const n of list.slice(0, MAX_NEIGHBOURS)) lines.push(`- \`${n.id}\` ${n.title ?? ''}: ${stateWord(n)}`);
  };
  neighbours('Prerequisites (what the learner already has):', node.prereqs);
  neighbours('Leads to:', node.leadsTo);

  if (existing.length) {
    lines.push('', 'Existing exercises for this node (make something new: a harder variant or a different angle, not a copy):');
    for (const e of existing) {
      const where = [e.host && `host ${e.host}`, e.archived && 'archived', e.state].filter(Boolean).join(', ');
      lines.push(`- ${e.ref}${e.difficulty ? ` (${e.difficulty})` : ''}${e.pattern ? `: ${e.pattern}` : ''}${where ? ` [${where}]` : ''}`);
    }
  }

  lines.push(
    '',
    `Write it under ${node.folder ?? 'teaching-exercises/'} on this host, in a topic folder that fits.`,
    `Write \`.grade/lesson.json\` with \`"nodes": ["${node.id}"]\` and its difficulty, pattern and tags.`,
    'Validate with `gh-md-editor brief --check <exercise folder>` and fix anything it reports.',
    `For more learner context run \`gh-md-editor brief --node ${node.id}\`.`,
  );
  return lines.join('\n');
}

// The planning prompt: for a node (the same `node` block as above) or, with
// null, for the day as a whole.
export function coachPrompt(node) {
  const lines = ['Use the roadmap-coach skill.'];
  if (!node) {
    lines.push('What should I learn next today?');
    return lines.join('\n');
  }
  lines.push(
    `Where do I stand on ${node.title ?? node.id} (${node.id}), and what should I do next?`,
    '',
    `Roadmap "${node.roadmap?.title ?? node.roadmap?.id ?? '?'}"; my state on this node: ${stateWord(node)}.`,
    `For learner context run \`gh-md-editor brief --node ${node.id}\`.`,
  );
  return lines.join('\n');
}
