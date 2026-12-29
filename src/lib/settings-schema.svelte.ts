// Every settings.json key this editor acts on, in one table. The Settings tab
// renders from it, and code reads a value with `setting(key)`, which falls back
// to the default here. Keys are VS Code's own wherever VS Code has one, so a
// settings.json shared with VS Code configures both; a key only this editor
// understands is prefixed `gh-md-editor.`.
//
// Adding a setting: add a row here, then read it with `setting()` where the
// behaviour lives. Nothing on the server needs to change.

import { editorSetting, loadLangAssociations } from './lang-assoc.svelte';

export type SettingType = 'boolean' | 'number' | 'string' | 'enum' | 'map' | 'json';

export interface SettingDef {
  key: string;
  // Category path, shown before the title and used for the table of contents.
  cat: string;
  title: string;
  desc: string;
  type: SettingType;
  default: unknown;
  min?: number;
  max?: number;
  // Whole numbers only.
  int?: boolean;
  options?: string[];
  optionDesc?: string[];
  // Can sit inside a `[python]` block and win for that language.
  perLanguage?: boolean;
  // Read once when a view opens; open views keep the old value.
  reopen?: boolean;
  // A `gh-md-editor.` key that wins over this VS Code key when set, so a
  // settings.json shared with VS Code can size this editor without touching
  // VS Code. Reading the VS Code key with `setting()` already applies it.
  overrides?: string;
  // Saved to the User file from either tab; the server never reads it from a
  // workspace .vscode/settings.json.
  userOnly?: boolean;
}

export const SETTINGS: SettingDef[] = [
  {
    key: 'gh-md-editor.files.associations',
    cat: 'Files',
    title: 'Associations',
    type: 'map',
    default: {},
    desc: 'Pick the language of files by glob pattern, e.g. "**/macros/**/*.sql" → Jinja. A pattern without a slash matches the file name only. The language is a name from Change Language Mode, a VS Code language id, or an extension. Only this editor reads this key, so VS Code ignores it.',
  },
  {
    key: 'gh-md-editor.links.openIn',
    cat: 'Gh-md-editor › Links',
    title: 'Open In',
    type: 'enum',
    default: 'window',
    options: ['window', 'tab'],
    optionDesc: [
      'A new browser window, the same one a Shift-click on a link opens.',
      "A new tab, the browser's default.",
    ],
    desc: 'Where a plain click on an external link opens it: preview and hover links, and the mermaid.live button. A click that says where to go wins over this setting: Cmd-click (Ctrl-click off the Mac) always opens a new tab and Shift-click a new window, in terminals and editors too.',
  },
  {
    key: 'editor.scrollbar.verticalScrollbarSize',
    cat: 'Editor › Scrollbar',
    title: 'Vertical Scrollbar Size',
    type: 'number',
    int: true,
    min: 4,
    max: 100,
    default: 14,
    desc: "Width in pixels of the overview ruler beside the editor's scrollbar. This is VS Code's own key, so in a shared settings.json it changes VS Code too.",
  },
  {
    key: 'gh-md-editor.editor.scrollbar.verticalScrollbarSize',
    cat: 'Gh-md-editor › Editor › Scrollbar',
    title: 'Vertical Scrollbar Size',
    type: 'number',
    int: true,
    min: 4,
    max: 100,
    default: null,
    desc: 'The same width for this editor only. Wins over Editor › Scrollbar: Vertical Scrollbar Size in the same file, and leaves VS Code alone.',
  },
  {
    key: 'editor.formatOnSave',
    cat: 'Editor',
    title: 'Format On Save',
    type: 'boolean',
    default: false,
    perLanguage: true,
    desc: 'Format the file through its language server before it is written. A save never waits more than 1.5 s for it.',
  },
  {
    key: 'editor.codeActionsOnSave',
    cat: 'Editor',
    title: 'Code Actions On Save',
    type: 'json',
    default: {},
    perLanguage: true,
    desc: 'Code actions run before the file is written, e.g. {"source.organizeImports": "explicit", "source.fixAll": "explicit"}.',
  },
  {
    key: 'editor.inlayHints.enabled',
    cat: 'Editor › Inlay Hints',
    title: 'Enabled',
    type: 'enum',
    default: 'on',
    options: ['on', 'onUnlessPressed', 'offUnlessPressed', 'off'],
    optionDesc: ['Shown', 'Shown (this editor has no press-to-hide)', 'Hidden (this editor has no press-to-show)', 'Hidden'],
    perLanguage: true,
    desc: 'Show parameter names and inferred types inline when the language server offers them.',
  },
  {
    key: 'editor.inlayHints.maximumLength',
    cat: 'Editor › Inlay Hints',
    title: 'Maximum Length',
    type: 'number',
    int: true,
    min: 0,
    max: 1000,
    default: 43,
    perLanguage: true,
    desc: 'Longest inlay hint shown, in characters. A longer hint is cut with an ellipsis; hover it for the full text. Hints also shrink, down to a bare ellipsis, when a line would otherwise push its code past the right edge of the editor. 0 removes this cap; the fitting to the editor width still applies.',
  },
  {
    key: 'editor.quickSuggestions',
    cat: 'Editor › Suggest',
    title: 'Quick Suggestions',
    type: 'boolean',
    default: true,
    desc: "Open the language server's completion list by itself while you type a word. Off: the list opens on Ctrl+Space, or after a trigger character such as `.` when Suggest On Trigger Characters is on. VS Code's key also takes an object per token type; here only true or false is read.",
  },
  {
    key: 'editor.quickSuggestionsDelay',
    cat: 'Editor › Suggest',
    title: 'Quick Suggestions Delay',
    type: 'number',
    int: true,
    min: 0,
    max: 2000,
    default: 150,
    reopen: true,
    desc: 'Milliseconds of typing pause before the completion list asks the language server. A longer pause keeps the list from flickering open on every keystroke. Applies when a language server starts. VS Code defaults to 10.',
  },
  {
    key: 'editor.suggestOnTriggerCharacters',
    cat: 'Editor › Suggest',
    title: 'Suggest On Trigger Characters',
    type: 'boolean',
    default: true,
    desc: 'Open the completion list when you type a character the language server names as a trigger, such as `.` after an object.',
  },
  {
    key: 'editor.codeLens',
    cat: 'Editor',
    title: 'Code Lens',
    type: 'boolean',
    default: true,
    desc: 'Show the reference count row above each declaration when a language server is running.',
  },
  // Editor: text
  {
    key: 'editor.fontSize',
    cat: 'Editor › Font',
    title: 'Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: 14,
    desc: 'Font size in pixels of the code editor, the diff and merge panes and the search editor.',
  },
  {
    key: 'editor.fontFamily',
    cat: 'Editor › Font',
    title: 'Font Family',
    type: 'string',
    default: 'ui-monospace, "SF Mono", Menlo, monospace',
    desc: 'A CSS font list for the same surfaces. The font has to be installed on the computer running the browser.',
  },
  {
    key: 'editor.lineHeight',
    cat: 'Editor › Font',
    title: 'Line Height',
    type: 'number',
    min: 0,
    max: 150,
    default: 0,
    desc: 'Line height. 0 keeps the built-in height, a value below 8 multiplies the font size, and a larger value is pixels, as in VS Code.',
  },
  // Size of the whole app
  {
    key: 'gh-md-editor.window.zoom',
    cat: 'Gh-md-editor › Window',
    title: 'Zoom',
    type: 'number',
    int: true,
    min: 50,
    max: 300,
    default: 100,
    desc: 'Scale of the whole app in percent: explorer, tabs, panels, editors and terminals together. 100 is normal size. It stacks with the browser zoom (Cmd/Ctrl + and -), which this editor leaves alone.',
  },
  {
    key: 'gh-md-editor.editor.fontSize',
    cat: 'Gh-md-editor › Editor › Font',
    title: 'Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: null,
    overrides: 'editor.fontSize',
    desc: 'Editor › Font: Font Size for this editor only. Wins over editor.fontSize and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.editor.fontFamily',
    cat: 'Gh-md-editor › Editor › Font',
    title: 'Font Family',
    type: 'string',
    default: null,
    overrides: 'editor.fontFamily',
    desc: 'Editor › Font: Font Family for this editor only. Wins over editor.fontFamily and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.editor.lineHeight',
    cat: 'Gh-md-editor › Editor › Font',
    title: 'Line Height',
    type: 'number',
    min: 0,
    max: 150,
    default: null,
    overrides: 'editor.lineHeight',
    desc: 'Editor › Font: Line Height for this editor only. Wins over editor.lineHeight and leaves VS Code alone.',
  },
  {
    key: 'editor.tabSize',
    cat: 'Editor › Indentation',
    title: 'Tab Size',
    type: 'number',
    int: true,
    min: 1,
    max: 16,
    default: 4,
    perLanguage: true,
    desc: 'How many columns a tab character takes, and how deep one indent is when Insert Spaces is on.',
  },
  {
    key: 'editor.insertSpaces',
    cat: 'Editor › Indentation',
    title: 'Insert Spaces',
    type: 'boolean',
    default: true,
    perLanguage: true,
    desc: 'Indent with spaces when Tab is pressed. Off indents with tab characters.',
  },
  {
    key: 'editor.detectIndentation',
    cat: 'Editor › Indentation',
    title: 'Detect Indentation',
    type: 'boolean',
    default: true,
    perLanguage: true,
    desc: "Indent the way the file already does. When a file's lines are indented with tabs, or with a clear number of spaces, that wins over Tab Size and Insert Spaces.",
  },
  {
    key: 'editor.wordWrap',
    cat: 'Editor',
    title: 'Word Wrap',
    type: 'enum',
    default: 'off',
    options: ['off', 'on', 'wordWrapColumn', 'bounded'],
    optionDesc: ['Lines never wrap', 'Lines wrap at the window edge', 'Treated as on', 'Treated as on'],
    desc: 'Whether long lines wrap, in every editor, diff and merge pane. The Toggle Word Wrap key (Alt+Z by default) still switches one tab; the palette command Toggle Word Wrap Default writes this setting.',
  },
  {
    key: 'editor.lineNumbers',
    cat: 'Editor',
    title: 'Line Numbers',
    type: 'enum',
    default: 'on',
    options: ['on', 'off', 'relative'],
    optionDesc: ['Absolute numbers', 'Hidden', 'Distance from the cursor line'],
    desc: 'How the line number gutter is shown in the code editor.',
  },
  {
    key: 'editor.renderLineHighlight',
    cat: 'Editor',
    title: 'Render Line Highlight',
    type: 'enum',
    default: 'line',
    options: ['none', 'gutter', 'line', 'all'],
    optionDesc: ['No highlight', 'The line number only', 'The text line only', 'Both'],
    desc: "How the cursor's line is highlighted.",
  },
  {
    key: 'editor.autoClosingBrackets',
    cat: 'Editor',
    title: 'Auto Closing Brackets',
    type: 'enum',
    default: 'never',
    options: ['always', 'languageDefined', 'beforeWhitespace', 'never'],
    optionDesc: ['Close brackets and quotes', 'Close what the language defines as pairs', 'Treated as languageDefined', 'Never'],
    perLanguage: true,
    desc: 'Type the closing bracket or quote when the opening one is typed. VS Code defaults to languageDefined; this editor keeps its old behaviour, never, until you set it.',
  },
  {
    key: 'editor.matchBrackets',
    cat: 'Editor',
    title: 'Match Brackets',
    type: 'enum',
    default: 'always',
    options: ['always', 'near', 'never'],
    optionDesc: ['Highlight the matching bracket', 'Treated as always', 'Never'],
    desc: 'Highlight the bracket matching the one beside the cursor.',
  },
  {
    key: 'editor.renderWhitespace',
    cat: 'Editor',
    title: 'Render Whitespace',
    type: 'enum',
    default: 'none',
    options: ['none', 'boundary', 'selection', 'trailing', 'all'],
    optionDesc: ['Never shown', 'Treated as all', 'Treated as none', 'Spaces at line ends only', 'Every space and tab'],
    desc: 'Draw spaces and tabs as visible marks. VS Code defaults to selection, which this editor does not draw.',
  },
  {
    key: 'editor.renderControlCharacters',
    cat: 'Editor',
    title: 'Render Control Characters',
    type: 'boolean',
    default: true,
    desc: 'Show invisible control characters, such as a zero-width space or a stray escape, as a visible placeholder.',
  },
  {
    key: 'editor.rulers',
    cat: 'Editor',
    title: 'Rulers',
    type: 'json',
    default: [],
    perLanguage: true,
    desc: 'Vertical lines at these columns, e.g. [80, 120]. VS Code\'s {"column": 80, "color": "#ff0000"} form also works.',
  },
  {
    key: 'editor.scrollBeyondLastLine',
    cat: 'Editor',
    title: 'Scroll Beyond Last Line',
    type: 'boolean',
    default: false,
    desc: 'Let the editor scroll until the last line sits at the top. VS Code defaults to true; this editor keeps its old behaviour, false, until you set it.',
  },
  {
    key: 'editor.cursorBlinking',
    cat: 'Editor › Cursor',
    title: 'Cursor Blinking',
    type: 'enum',
    default: 'blink',
    options: ['blink', 'smooth', 'phase', 'expand', 'solid'],
    optionDesc: ['Blinks', 'Treated as blink', 'Treated as blink', 'Treated as blink', 'Never blinks'],
    desc: 'Whether the text cursor blinks.',
  },
  {
    key: 'editor.occurrencesHighlight',
    cat: 'Editor',
    title: 'Occurrences Highlight',
    type: 'boolean',
    default: true,
    desc: 'Highlight the other occurrences of the word the cursor is in, and of the selected text.',
  },
  {
    key: 'gh-md-editor.occurrencesHighlight.trigger',
    cat: 'Gh-md-editor › Editor',
    title: 'Occurrences Highlight Trigger',
    type: 'enum',
    default: 'click',
    options: ['click', 'cursor'],
    optionDesc: [
      'Only a mouse click into a word highlights its other occurrences. Moving the cursor with the keyboard clears the highlight.',
      "Any cursor move you make, mouse or keyboard, highlights the word it lands in. This is VS Code's behaviour.",
    ],
    desc: 'What makes Editor: Occurrences Highlight light up the word the cursor is in. Typing never does: an edit clears the highlight, as in VS Code. Selecting text, for example by double-clicking a word, highlights its copies either way. VS Code has no such setting.',
  },
  {
    key: 'editor.folding',
    cat: 'Editor › Folding',
    title: 'Folding',
    type: 'boolean',
    default: true,
    desc: 'Show the fold arrows beside the line numbers and allow folding.',
  },
  {
    key: 'editor.stickyScroll.enabled',
    cat: 'Editor › Sticky Scroll',
    title: 'Enabled',
    type: 'boolean',
    default: true,
    desc: 'Pin the headers of the scopes the top line sits in to the top of the editor.',
  },
  {
    key: 'editor.stickyScroll.maxLineCount',
    cat: 'Editor › Sticky Scroll',
    title: 'Max Line Count',
    type: 'number',
    int: true,
    min: 1,
    max: 20,
    default: 5,
    desc: 'How many pinned header lines to show at most.',
  },
  {
    key: 'editor.guides.indentation',
    cat: 'Editor › Guides',
    title: 'Indentation',
    type: 'boolean',
    default: true,
    desc: 'Draw a vertical guide at each indent level.',
  },
  {
    key: 'editor.guides.highlightActiveIndentation',
    cat: 'Editor › Guides',
    title: 'Highlight Active Indentation',
    type: 'boolean',
    default: true,
    desc: "Brighten the guide of the block the cursor is in.",
  },
  {
    key: 'gh-md-editor.editor.indentRainbow',
    cat: 'Gh-md-editor › Editor',
    title: 'Indent Rainbow',
    type: 'boolean',
    default: true,
    desc: 'Tint each indent level a different colour, like the indent-rainbow extension.',
  },
  // Files
  {
    key: 'files.trimTrailingWhitespace',
    cat: 'Files',
    title: 'Trim Trailing Whitespace',
    type: 'boolean',
    default: false,
    perLanguage: true,
    desc: 'Remove spaces and tabs at the end of every line when the file is saved.',
  },
  {
    key: 'files.insertFinalNewline',
    cat: 'Files',
    title: 'Insert Final Newline',
    type: 'boolean',
    default: false,
    perLanguage: true,
    desc: 'End the file with a newline when it is saved.',
  },
  {
    key: 'files.trimFinalNewlines',
    cat: 'Files',
    title: 'Trim Final Newlines',
    type: 'boolean',
    default: false,
    perLanguage: true,
    desc: 'Remove the empty lines after the last line of text when the file is saved, keeping one newline.',
  },
  {
    key: 'workbench.editorLargeFileConfirmation',
    cat: 'Files',
    title: 'Large File Confirmation',
    type: 'number',
    default: 50,
    min: 1,
    max: 4096,
    desc: 'Size in MB above which a file is not loaded on open. The tab shows "Open Anyway" instead, which streams the file with a progress bar into a lightweight read-only viewer.',
  },
  // Workbench
  {
    key: 'workbench.editor.enablePreview',
    cat: 'Workbench › Editor',
    title: 'Enable Preview',
    type: 'boolean',
    default: true,
    desc: 'A file opened with a single click replaces the previous preview tab (shown in italics) until it is edited or double-clicked.',
  },
  {
    key: 'workbench.tree.indent',
    cat: 'Workbench › Tree',
    title: 'Indent',
    type: 'number',
    int: true,
    min: 4,
    max: 40,
    default: 14,
    desc: 'Indent in pixels of each level in the Explorer and Source Control trees. VS Code defaults to 8.',
  },
  {
    key: 'breadcrumbs.enabled',
    cat: 'Workbench › Breadcrumbs',
    title: 'Enabled',
    type: 'boolean',
    default: true,
    desc: 'Show the path of the open file above the editor.',
  },
  {
    key: 'window.confirmBeforeClose',
    cat: 'Window',
    title: 'Confirm Before Close',
    type: 'enum',
    default: 'always',
    options: ['always', 'keyboardOnly', 'never'],
    optionDesc: ['Ask before the browser tab closes or reloads', 'Treated as always: a browser cannot tell how the tab is being closed', 'Never ask'],
    desc: 'Ask before the page is closed or reloaded. Unsaved edits are kept as drafts either way.',
  },
  // Markdown
  {
    key: 'markdown.preview.fontSize',
    cat: 'Markdown › Preview',
    title: 'Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: 16,
    desc: 'Font size in pixels of the markdown preview. Headings scale with it. VS Code defaults to 14.',
  },
  {
    key: 'gh-md-editor.markdown.preview.fontSize',
    cat: 'Gh-md-editor › Markdown',
    title: 'Preview Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: null,
    overrides: 'markdown.preview.fontSize',
    desc: 'Markdown › Preview: Font Size for this editor only. Wins over markdown.preview.fontSize and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.markdown.pasteImage.folder',
    cat: 'Gh-md-editor › Markdown',
    title: 'Paste Image Folder',
    type: 'string',
    default: 'assets/${documentBaseName}',
    desc: 'Where an image pasted or dropped into a markdown file is saved, relative to that file. ${documentBaseName} is the file name without .md, so notes/plan.md saves into notes/assets/plan/.',
  },
  {
    key: 'gh-md-editor.markdown.pasteImage.width',
    cat: 'Gh-md-editor › Markdown',
    title: 'Paste Image Width',
    type: 'number',
    int: true,
    min: 0,
    max: 10000,
    default: 0,
    desc: 'Width in pixels given to a pasted or dropped image. 0 inserts plain ![image](path); any other value inserts <img src="path" alt="image" width="N">, which renders sized on GitHub and in VS Code.',
  },
  // Git
  {
    key: 'git.blame.editorDecoration.enabled',
    cat: 'Git › Blame',
    title: 'Editor Decoration Enabled',
    type: 'boolean',
    default: false,
    desc: "Show who last changed the cursor's line at the end of it. The palette command Toggle Inline Blame writes this setting.",
  },
  {
    key: 'gh-md-editor.git.blame.gutter',
    cat: 'Gh-md-editor › Git',
    title: 'Blame Gutter',
    type: 'boolean',
    default: false,
    desc: 'Show a blame column at the left of every editor. The palette command Toggle Blame writes this setting.',
  },
  // Terminal
  {
    key: 'terminal.integrated.fontSize',
    cat: 'Terminal',
    title: 'Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: 13,
    desc: 'Font size in pixels of the terminal.',
  },
  {
    key: 'terminal.integrated.fontFamily',
    cat: 'Terminal',
    title: 'Font Family',
    type: 'string',
    default: '',
    desc: 'A CSS font list for the terminal. Empty uses the built-in monospace list.',
  },
  {
    key: 'terminal.integrated.lineHeight',
    cat: 'Terminal',
    title: 'Line Height',
    type: 'number',
    min: 1,
    max: 3,
    default: 1,
    desc: 'Line height as a multiple of the font size.',
  },
  {
    key: 'gh-md-editor.terminal.fontSize',
    cat: 'Gh-md-editor › Terminal',
    title: 'Font Size',
    type: 'number',
    min: 6,
    max: 100,
    default: null,
    overrides: 'terminal.integrated.fontSize',
    desc: 'Terminal: Font Size for this editor only. Wins over terminal.integrated.fontSize and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.terminal.fontFamily',
    cat: 'Gh-md-editor › Terminal',
    title: 'Font Family',
    type: 'string',
    default: null,
    overrides: 'terminal.integrated.fontFamily',
    desc: 'Terminal: Font Family for this editor only. Wins over terminal.integrated.fontFamily and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.terminal.lineHeight',
    cat: 'Gh-md-editor › Terminal',
    title: 'Line Height',
    type: 'number',
    min: 1,
    max: 3,
    default: null,
    overrides: 'terminal.integrated.lineHeight',
    desc: 'Terminal: Line Height for this editor only. Wins over terminal.integrated.lineHeight and leaves VS Code alone.',
  },
  {
    key: 'gh-md-editor.chat.fontSize',
    cat: 'Gh-md-editor › Chat',
    title: 'Font Size',
    type: 'number',
    min: 8,
    max: 24,
    default: null,
    desc: 'Font size in pixels of the Chat view, separate from the terminal, so a smaller font fits wider output without widening the panel. Empty follows the terminal font size. The zoom buttons beside the chat write this key; clicking the percentage between them clears it.',
  },
  {
    key: 'terminal.integrated.cursorBlinking',
    cat: 'Terminal',
    title: 'Cursor Blinking',
    type: 'boolean',
    default: true,
    desc: 'Whether the terminal cursor blinks. VS Code defaults to false.',
  },
  {
    key: 'terminal.integrated.cursorStyle',
    cat: 'Terminal',
    title: 'Cursor Style',
    type: 'enum',
    default: 'block',
    options: ['block', 'line', 'underline'],
    desc: 'The shape of the terminal cursor.',
  },
  {
    key: 'terminal.integrated.scrollback',
    cat: 'Terminal',
    title: 'Scrollback',
    type: 'number',
    int: true,
    min: 100,
    max: 100000,
    default: 5000,
    desc: 'How many lines the terminal keeps above the screen. Applies to terminals opened after the change.',
    reopen: true,
  },
  {
    key: 'gh-md-editor.languageServers',
    cat: 'Gh-md-editor › Language Servers',
    userOnly: true,
    title: 'Start Options',
    type: 'json',
    default: {},
    desc: 'User setting. Extra arguments, environment variables and settings per language server, e.g. {"ty": {"env": {"TY_LOG": "debug"}, "settings": {"ty.configuration": {"rules": {"import-not-found": "ignore"}}}}, "terraform": {"args": ["-log-file=/tmp/terraform-ls.log"]}}. `args` are added after the built-in ones. `settings` use the names they have in settings.json. Restart the server in the Language Servers panel to apply a change; a value that cannot be used is named there. Never read from a project.',
  },
  // Exercise engine: the server reads these from the User settings file
  // (GET /api/teach/settings), so set them on the User tab.
  {
    key: 'exercises.enabled',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Enabled',
    type: 'boolean',
    default: false,
    desc: 'User setting. Show the Exercises side view for every teaching-exercises/<topic>/<exercise> folder in the workspace, with a Check solution button that runs the grader.',
  },
  {
    key: 'exercises.home',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Exercise folder',
    type: 'string',
    default: '~/dev/exercises',
    desc: 'User setting. Where new and restored exercises are saved. Each one remembers the project it came from. Changing this does not move exercises you already have. To move them, run `gh-md-editor exercises move`.',
  },
  {
    key: 'python.scriptEnvironments',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Python script environments',
    type: 'enum',
    default: 'exercises',
    options: ['exercises', 'all', 'off'],
    desc: 'User setting. Which Python files get a language server of their own, with the packages their `# /// script` header lists, installed by uv into its cache. `exercises`: files in exercise folders. `all`: every script with such a header too; installing a package can run its build code, so pick this only if you trust the scripts you open. `off`: none.',
  },
  {
    key: 'exercises.model',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Model',
    type: 'string',
    default: 'claude-sonnet-5-5',
    desc: 'User setting. The model the grader runs on. It replaces `{model}` in the grader command.',
  },
  {
    key: 'exercises.graderCommand',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Grader Command',
    type: 'json',
    default: ['claude', '-p', '{prompt}', '--model', '{model}', '--setting-sources', 'project', '--output-format', 'stream-json', '--verbose', '--allowedTools', 'Bash Read'],
    desc: 'User setting. The harness that grades an exercise, run in the exercise folder. An array runs without a shell; a string runs through your shell with the prompt in $GMD_GRADER_PROMPT. `{prompt}` and `{model}` are filled in. Its last output line must be a JSON verdict.',
  },
  {
    key: 'exercises.graderPrompt',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Grader Prompt',
    type: 'string',
    default: '',
    desc: "User setting. The grading prompt when an exercise has no .grade/prompt.md. Empty uses the built-in prompt.",
  },
  {
    key: 'chat.enabled',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Chat Enabled',
    type: 'boolean',
    default: false,
    desc: 'User setting. Show Chat in the right panel beside Source Control, which lists the chats started from grading and every other chat, and starts new ones. With tmux on the host each chat is a tmux session, so it survives a server restart.',
  },
  {
    key: 'chat.command',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Chat Command',
    type: 'string',
    default: 'claude',
    desc: 'User setting. The command a new chat runs.',
  },
  {
    key: 'chat.resumeCommand',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Chat Resume Command',
    type: 'string',
    default: 'claude --resume {sessionId}',
    desc: 'User setting. The command that continues a grading as a chat. `{sessionId}` is filled in.',
  },
  {
    key: 'chat.pairProgramming',
    cat: 'Exercise engine',
    userOnly: true,
    title: 'Continue chat starts pair programming',
    type: 'boolean',
    default: false,
    desc: 'User setting. When you continue a grading as a chat, or start a chat in an exercise folder, the chat runs in the exercise folder and is told to follow your changes there, so it can tutor you as you edit. The folder is passed in the environment variable `PAIR_PROGRAMMING_WATCH`, so this needs a chat tool, or a hook in it, that reads that variable; other tools ignore it. Grading never gets it. Applies to the next chat you open, not to one already running.',
  },
];

// Writes one key to the user's settings file (~/.config/gh-md-editor/settings.json)
// and reloads, for the palette toggles that used to keep their state in the browser.
export async function writeUserSetting(key: string, value: unknown): Promise<void> {
  const { currentWorkspace } = await import('./lsp-control.svelte');
  const r = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace: currentWorkspace(), scope: 'user', key, value }),
  });
  if (!r.ok) throw new Error(`settings: HTTP ${r.status}`);
  await loadLangAssociations(true);
  window.dispatchEvent(new CustomEvent('gmd:settings-changed'));
  window.dispatchEvent(new CustomEvent('gmd:git-refresh'));
}

export const SETTING_BY_KEY = new Map(SETTINGS.map((d) => [d.key, d]));
// VS Code key -> the gh-md-editor key that wins over it.
const OVERRIDDEN_BY = new Map(SETTINGS.filter((d) => d.overrides).map((d) => [d.overrides!, d]));

// Whether the user set this key, or the gh-md-editor key that wins over it,
// as opposed to it falling back to its default.
export function settingIsSet(key: string): boolean {
  const o = OVERRIDDEN_BY.get(key);
  if (o && editorSetting(o.key) != null) return true;
  return editorSetting(key) !== undefined;
}

// Why a value cannot be used for this setting, or null when it can.
export function settingError(d: SettingDef, v: unknown): string | null {
  if (v === undefined || v === null) return null;
  switch (d.type) {
    case 'boolean':
      return typeof v === 'boolean' ? null : 'must be true or false';
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'must be a number';
      if (d.int && !Number.isInteger(v)) return 'must be a whole number';
      if (d.min !== undefined && v < d.min) return `must be at least ${d.min}`;
      if (d.max !== undefined && v > d.max) return `must be at most ${d.max}`;
      return null;
    case 'string':
      return typeof v === 'string' ? null : 'must be a string';
    case 'enum':
      return d.options?.includes(v as string) ? null : `must be one of ${d.options?.join(', ')}`;
    case 'map':
      return v && typeof v === 'object' && !Array.isArray(v) ? null : 'must be an object';
    default:
      return null;
  }
}

// The value in effect: a `[language]` block, then the files in order, then the
// default. A value of the wrong type is ignored, as VS Code does.
export function setting<T = unknown>(key: string, languageId?: string | null): T {
  const o = OVERRIDDEN_BY.get(key);
  if (o) {
    const v = editorSetting(o.key, o.perLanguage ? languageId : null);
    if (v !== undefined && v !== null && !settingError(o, v)) return v as T;
  }
  const d = SETTING_BY_KEY.get(key);
  const v = editorSetting(key, d?.perLanguage ? languageId : null);
  if (v === undefined || (d && settingError(d, v))) return (d?.default ?? undefined) as T;
  return v as T;
}

// Settings that act through CSS: written to :root as variables the editor
// themes read with a fallback, so an unset key leaves each surface its own
// built-in size (the diff panes are smaller than the code editor).
if (typeof window !== 'undefined') {
  $effect.root(() => {
    $effect(() => {
      const root = document.documentElement.style;
      const put = (name: string, v: string | null) => (v === null ? root.removeProperty(name) : root.setProperty(name, v));
      const size = settingIsSet('editor.fontSize') ? setting<number>('editor.fontSize') : null;
      put('--gmd-editor-font-size', size === null ? null : `${size}px`);
      const family = setting<string>('editor.fontFamily');
      put('--gmd-editor-font-family', !settingIsSet('editor.fontFamily') || !family.trim() ? null : family);
      // VS Code: 0 is automatic, below 8 a multiple of the font size, else pixels.
      const lh = setting<number>('editor.lineHeight');
      put('--gmd-editor-line-height', !lh ? null : lh < 8 ? String(lh) : `${lh}px`);
      const md = settingIsSet('markdown.preview.fontSize') ? setting<number>('markdown.preview.fontSize') : null;
      put('--gmd-preview-font-size', md === null ? null : `${md}px`);
      // The whole app, through CSS zoom on the page root: every px size in
      // every component scales with it, and the root's 100vh/100vw sizes are
      // divided back (App-server.svelte) so the zoomed app fills the window.
      const zoom = setting<number>('gh-md-editor.window.zoom') / 100;
      root.zoom = zoom === 1 ? '' : String(zoom);
      put('--gmd-zoom', zoom === 1 ? null : String(zoom));
    });
  });
}
