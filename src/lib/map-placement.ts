// The Map's placement logic for the command line. `npm run build:server` bundles
// this into server/dist/map-placement.mjs, so `gh-md-editor unplaced` and
// `guesses --dry-run` place items with the same code as the Map.
import { asLesson, topicMetaOf } from './lesson';
import { buildLearningGraph, stateOfRow, type GraphExercise, type LearningGraphInput } from './learning-graph';

export { buildLearningGraph, UNPLACED_ID } from './learning-graph';
export { exercisesIn, selectIndex } from './select-index';

type Row = Omit<GraphExercise, 'lesson'> & { topicPath: string; lesson?: unknown; topicMeta?: unknown };
const withLesson = (row: Row) => {
  const exercise = { ...row, lesson: asLesson(row.lesson) } as GraphExercise;
  return { ...exercise, state: stateOfRow(exercise) };
};

// The server's answers as the graph's input, put together as the Map does it.
export function buildFromAnswers({ home, otherHosts, ...rest }: {
  home: { items: Row[]; topicMeta?: unknown };
  otherHosts: Row[];
} & Pick<LearningGraphInput, 'roadmaps' | 'progress' | 'guesses' | 'overrides'>) {
  return buildLearningGraph({
    ...rest,
    exercises: [...home.items, ...otherHosts].map(withLesson),
    topicMeta: topicMetaOf(home.items, home.topicMeta),
  });
}
export { nearName } from './select-suggest';
