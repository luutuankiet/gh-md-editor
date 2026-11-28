import { LanguageDescription } from '@codemirror/language';
import { sql } from '@codemirror/lang-sql';
import { javascript } from '@codemirror/lang-javascript';
import { python } from '@codemirror/lang-python';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { html as htmlLang } from '@codemirror/lang-html';
import { css as cssLang } from '@codemirror/lang-css';

// Pre-resolved grammars for the fenced-code languages markdown drafts use most.
// language-data's lazy descriptions load on demand, but the first parse treats
// the fence as plain text and the re-decorate after the load is unreliable for
// fences already parsed. Resolving these up front means they colour on first
// paint. Shared by the markdown pane and the code editor's Markdown grammar.
export const PRELOADED_LANGS = [
  LanguageDescription.of({ name: 'sql', alias: ['postgresql', 'mysql'], extensions: ['sql'], support: sql() }),
  LanguageDescription.of({ name: 'typescript', alias: ['ts', 'tsx'], extensions: ['ts', 'tsx'], support: javascript({ typescript: true, jsx: true }) }),
  LanguageDescription.of({ name: 'javascript', alias: ['js', 'jsx', 'node'], extensions: ['js', 'jsx', 'mjs', 'cjs'], support: javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'python', alias: ['py'], extensions: ['py'], support: python() }),
  LanguageDescription.of({ name: 'json', extensions: ['json'], support: json() }),
  LanguageDescription.of({ name: 'yaml', alias: ['yml'], extensions: ['yaml', 'yml'], support: yaml() }),
  LanguageDescription.of({ name: 'html', alias: ['htm'], extensions: ['html', 'htm'], support: htmlLang() }),
  LanguageDescription.of({ name: 'css', extensions: ['css'], support: cssLang() }),
];
