// The right-click menu a page gives to every exercise row on it, through Svelte's context.
import type { FleetRow, HomeExercise } from './exercises-home.svelte';

export const ROW_MENU = 'exercise-row-menu';
export type RowMenu = (e: MouseEvent, row: { item?: HomeExercise; remote?: FleetRow; node?: string }) => void;   // node: its Map id, when that is all the caller has
