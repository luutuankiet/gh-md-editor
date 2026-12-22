// Where an editor's hover cards live when that is not its own DOM. The peek's
// editor sits inside another editor's text, whose later lines and scrollbar
// strip paint over anything drawn in there, so its cards go beside the outer
// editor instead (see peek.ts).
import type { EditorView } from '@codemirror/view';

const hosts = new WeakMap<EditorView, HTMLElement>();

export const setCardHost = (view: EditorView, host: HTMLElement) => void hosts.set(view, host);

export const cardHost = (view: EditorView): HTMLElement => hosts.get(view) ?? view.dom;
