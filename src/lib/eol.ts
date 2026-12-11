// Line endings at the edge of a CodeMirror document.
//
// A CodeMirror document stores every line break as \n. Text built by hand with
// split('\n') keeps the \r of a CRLF file at the end of each line, and the
// control-character highlighter then draws it as a red CR mark. Split with
// splitLines instead, and write the file's own ending back with withEol.
import { Text } from '@codemirror/state';

export type Eol = '\n' | '\r\n';

/** The ending a file uses: CRLF when it has any, else LF. */
export const eolOf = (text: string): Eol => (text.includes('\r\n') ? '\r\n' : '\n');

/** Lines the way EditorState splits a doc: \r\n, \r and \n all end a line. */
export const splitLines = (text: string): string[] => text.split(/\r\n?|\n/);

export const textOf = (text: string): Text => Text.of(splitLines(text));

/** The document as file text with `eol` between lines. */
export const withEol = (doc: Text, eol: Eol): string =>
  eol === '\n' ? doc.toString() : doc.sliceString(0, doc.length, eol);
