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
    ...(node.project ? [`After writing the files run \`gh-md-editor exercises root <exercise folder> --project ${shellWord(node.project)}\`.`] : []),
    'Validate with `gh-md-editor brief --check <exercise folder>` and fix anything it reports.',
    `For more learner context run \`gh-md-editor brief --node ${node.id}\`.`,
  );
  return lines.join('\n');
}

const shellWord = (text) => (/^[\w@%+=:,./~-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`);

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

// A prompt for any item of the Map, or for an exercise set, from what the page
// already knows. exercises: [{ ref, state, byHand, host, archived }]; `host` only
// when the exercise is not on this one.
const WEAKEST = 'Find the weakest skill below it, tell me which and why, then build 1 exercise of 2 to 4 steps for that skill.';
const WHICH_SKILL = 'Which skill below it should I work on next, and why?';
const SCOPE_ASKS = {
  practice: {
    domain: () => WEAKEST,
    area: () => WEAKEST,
    skill: ({ id }) => `Build 1 exercise of 2 to 4 steps. Put \`"skills": ["${id.replace(/^skills\./, '')}"]\` in \`.grade/lesson.json\`.`,
    topic: ({ id }) => `Build 1 exercise of 2 to 4 steps for this topic. Put \`"nodes": ["${id}"]\` in \`.grade/lesson.json\`.`,
    set: ({ id }) => `Add the next exercise to the folder \`${id}\`. Continue its numbering and do not repeat what is there.`,
    exercise: () => 'Build a harder variant or a different angle, not a copy. Keep the same topic and skills in `.grade/lesson.json`.',
  },
  plan: {
    domain: () => WHICH_SKILL,
    area: () => WHICH_SKILL,
    skill: () => 'Where do I stand on this skill, and what is next?',
    topic: () => 'Where do I stand on this topic, and what is next?',
    set: () => 'What is missing from this set, and which topics does it cover?',
    exercise: () => 'What should I do after this exercise?',
    roadmap: () => 'Where do I stand on this roadmap, and what is next?',
    principle: () => 'Where have I practised this principle, and where should I next?',
  },
};
function scopeState({ state, byHand }) {
  if (state === 'done') return byHand === false ? 'passed' : byHand === true ? 'self-marked' : 'done';
  return state === 'attempted' ? 'in progress' : 'new';
}

export function scopePrompt(scope) {
  const { ask, kind, title, about, path = [], exercises = [] } = scope;
  const id = scope.id.replace(/^roadmap:/, '');  // the Map's prefix; a roadmap is stored without it
  const want = SCOPE_ASKS[ask]?.[kind];
  if (!want) return null;
  const live = exercises.filter((e) => !e.archived);
  const lines = [
    ask === 'practice' ? `Use the ${LEARNING_SKILL} skill to build exercises for ${title}.` : `Use the ${LEARNING_SKILL} skill to plan my learning.`,
  ];
  // The first line of a plan does not name the item, and a set is on no path.
  if (ask === 'plan') lines.push(`About: ${title}`);
  if (path.length) lines.push(`Where it sits: ${path.join(' > ')}`);
  if (kind !== 'set') lines.push(`Id: \`${id}\``);
  if (about) lines.push(about);
  lines.push('');
  if (live.length) lines.push('Exercises:', ...live.slice(0, 8).map((e) => `- ${e.ref} (${scopeState(e)})`));
  else lines.push('No exercises yet.');
  if (live.length > 8) lines.push(`- and ${live.length - 8} more`);
  if ((kind === 'set' || kind === 'exercise') && live.length && live.every((e) => e.host)) lines.push(`It is on host ${live[0].host}.`);
  lines.push('', want(scope));
  if (ask === 'practice') lines.push('Validate with `gh-md-editor brief --check <exercise folder>` and fix anything it reports.');
  return lines.join('\n');
}

// The ?folder=&exercise= address of an exercise on the host that holds it.
export function remoteHref(e, openUrl) {
  const holder = e.path.replace(/\/?teaching-exercises\/[^/]+\/[^/]+$/, '');
  const dated = /^(?:(.*)\/)?tmp\/\d{8}$/.exec(holder);
  const project = dated ? (dated[1] || '/') : holder;
  const q = new URLSearchParams();
  // In that host's exercise folder the path names no project: use the one the row
  // carries, else open the exercise's own folder.
  if (!dated && /\/\d{8}$/.test(holder)) {
    q.set('folder', e.project || e.path);
    q.set('exercise', e.path);
    return `${openUrl.replace(/\/+$/, '')}/?${q}`;
  }
  if (project) q.set('folder', project);
  // Named from the project on: the page that opens it drops a leading slash.
  q.set('exercise', project ? e.path.slice(project.length).replace(/^\/+/, '') : e.path);
  return `${openUrl.replace(/\/+$/, '')}/?${q}`;
}
