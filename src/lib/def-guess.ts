// Rules for go to definition's last resort, the root-wide name search. It only
// runs when no language server covers the file, and even then a guess must not
// cross languages: `from` in a Python file has nothing to do with a heading in
// a markdown file or a variable in a JavaScript one.

import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';

type TreeNode = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>;

// Extensions that can define names for each other. A file whose extension is
// in none of these only matches its own extension.
const FAMILIES: string[][] = [
  ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'svelte', 'vue', 'astro'],
  ['py', 'pyi'],
  // dbt models and macros: Jinja inside SQL, macros sometimes in .jinja files.
  ['sql', 'jinja', 'jinja2', 'j2'],
  ['lkml', 'lookml'],
  ['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx'],
  ['java', 'kt', 'kts', 'scala'],
  ['sh', 'bash', 'zsh'],
  ['md', 'markdown', 'mdx'],
  ['yml', 'yaml'],
];

function extOf(path: string): string {
  const m = /\.([^./]+)$/.exec(path);
  return m ? m[1].toLowerCase() : '';
}

/** True when a definition found in `candidate` can be meant by a name used in `from`. */
export function sameLanguageFamily(from: string, candidate: string): boolean {
  const a = extOf(from);
  const b = extOf(candidate);
  if (!a || !b) return a === b;
  if (a === b) return true;
  return FAMILIES.some((f) => f.includes(a) && f.includes(b));
}

// Parsers name a keyword's node after the keyword itself (`from`, `def`,
// `import`), so a node whose name is the word is a keyword. The list covers a
// file whose parser has not reached the word yet, or that has none.
const KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'def', 'default', 'del', 'do', 'elif', 'else', 'except', 'export', 'extends', 'false', 'False',
  'finally', 'for', 'from', 'function', 'global', 'if', 'import', 'in', 'instanceof', 'is', 'lambda',
  'let', 'new', 'nonlocal', 'None', 'not', 'null', 'or', 'pass', 'raise', 'return', 'self',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'True', 'try', 'typeof', 'undefined', 'var',
  'void', 'while', 'with', 'yield',
]);

/**
 * Why the word at `pos` is not worth a name search, or '' when it is: a
 * language keyword, or a word inside a comment or a string (a docstring
 * included), where it is prose rather than a name.
 */
export function unguessableReason(state: EditorState, pos: number, word: string): string {
  if (KEYWORDS.has(word)) return `“${word}” is a keyword`;
  // Side 1 picks the node starting at `pos` when the caret sits between two.
  for (let n: TreeNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    const name = n.type.name;
    // Code inside a string (`${name}`, an f-string's {name}) is still code.
    if (/Interpolation|FormatReplacement/.test(name)) break;
    if (name === word) return `“${word}” is a keyword`;
    if (/Comment/.test(name)) return `“${word}” is inside a comment`;
    if (/String|Docstring|TemplateString/.test(name)) return `“${word}” is inside a string`;
  }
  return '';
}
