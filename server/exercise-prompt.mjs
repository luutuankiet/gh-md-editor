// The prompts the page copies for an agent. One skill, LEARNING_SKILL, covers
// all of them and each prompt opens by naming it: coachPrompt (plan: where you
// stand, what next), exercisePrompt and practicePrompt (practice: build
// exercises for one node, or for a topic by name) and reviewPrompt (look back
// on a session). ASKS lists the three requests in plain words. Shared by the
// page (imported from src/), the brief route and `gh-md-editor brief --node <id>
// --prompt`, so all three give the same text. Plain JS with no imports so the
// browser bundle and the unbundled server can both load it; types sit in
// exercise-prompt.d.mts.
//
// Input is the `node` block of the brief's JSON answer
// (`GET /api/learner/brief?node=<id>&format=json` → .node).

export const LEARNING_SKILL = 'teach-ide';

// What you can ask that skill for; the page shows it beside the copy buttons.
export const ASKS = [
  { ask: 'plan', label: 'Plan what is next', when: "where you stand, what to learn next, roadmap changes, today's check-in." },
  { ask: 'practice', label: 'Practise a topic', when: 'builds new exercises for one topic you want to strengthen.' },
  { ask: 'review', label: 'Look back on a session', when: 'paste it into a session you worked in, to see what it taught and where that sits on your roadmaps.' },
];

const MAX_EXISTING = 8;
const MAX_NEIGHBOURS = 8;

const stateWord = (n) => `${n.state ?? 'new'}${n.passes ? `, ${n.passes} pass${n.passes === 1 ? '' : 'es'}` : ''}`;

// `02-latest-answer-wins` reads as `Latest answer wins`.
export function exerciseTitle(name) {
  const words = name.replace(/^\d+[-_. ]+/, '').replace(/[-_]+/g, ' ').trim() || name;
  return words[0].toUpperCase() + words.slice(1);
}

// node: {id, title, about, state, tags, roadmap: {id, title}, prereqs, leadsTo,
// exercises: [{ref, host, path, readme, archived, pattern, difficulty, state}],
// folder} → the prompt text.
export function exercisePrompt(node) {
  const existing = (node.exercises ?? []).slice(0, MAX_EXISTING);
  const lines = [
    `Use the ${LEARNING_SKILL} skill to build exercises for ${node.title ?? node.id} (${node.id}).`,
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
  const lines = [`Use the ${LEARNING_SKILL} skill to plan my learning.`];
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

// Practice without a node: a topic by name, or none and the agent picks a weak one.
export function practicePrompt(topic) {
  return [
    `Use the ${LEARNING_SKILL} skill to build exercises.`,
    topic
      ? `Build new exercises for the topic "${topic}".`
      : 'Pick one topic I am weak on (from my roadmaps and recent exercises), tell me which, then build new exercises for it.',
  ].join('\n');
}

// For pasting into a session that already did some work.
export function reviewPrompt() {
  return [
    `Use the ${LEARNING_SKILL} skill to look back on this session.`,
    'Which fundamentals did it turn on, and where does each one sit on my roadmaps?',
    'Then offer what to add to a roadmap or practise; change nothing until I pick.',
  ].join('\n');
}
