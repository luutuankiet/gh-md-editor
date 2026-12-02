// User-configured file → language associations (and the scrollbar width), read by the server from the
// `gh-md-editor.files.associations` key of VS Code's settings.json files (the
// open workspace's .vscode/settings.json and the user-level ones). Reactive, so
// every open editor re-resolves its grammar once the rules arrive.

export interface AssocRule {
  pattern: string;
  lang: string;
  re: RegExp;
  // A pattern with no `/` matches the file name only, as in VS Code.
  baseOnly: boolean;
}

export const langAssoc = $state<{ rules: AssocRule[]; errors: { file: string; key?: string; error: string }[] }>({
  rules: [],
  errors: [],
});

// VS Code glob subset: `**` crosses folders, `*` and `?` stay inside one,
// `{a,b}` alternates. Matched against the whole name, case-sensitively.
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { depth++; re += '(?:'; }
    else if (c === '}' && depth) { depth--; re += ')'; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function matchAssoc(pathOrName: string): string | null {
  if (!langAssoc.rules.length || !pathOrName) return null;
  const p = pathOrName.replace(/\\/g, '/').replace(/^\.?\//, '');
  const base = p.slice(p.lastIndexOf('/') + 1);
  // Last rule wins, like a later settings file overriding an earlier one.
  for (let i = langAssoc.rules.length - 1; i >= 0; i--) {
    const r = langAssoc.rules[i];
    if (r.re.test(r.baseOnly ? base : p)) return r.lang;
  }
  return null;
}

// VS Code editor keys from the same files: `global` is top-level, `languages`
// holds `[python]`-style blocks, which win for their language.
// `all` is every top-level key across the files, later file winning, which is
// what the schema-driven settings (src/lib/settings-schema.ts) read.
export const editorSettings = $state<{ global: Record<string, unknown>; languages: Record<string, Record<string, unknown>>; all: Record<string, unknown> }>({
  global: {},
  languages: {},
  all: {},
});

export function editorSetting(key: string, languageId?: string | null): unknown {
  const lang = languageId ? editorSettings.languages[languageId] : undefined;
  if (lang && key in lang) return lang[key];
  return key in editorSettings.global ? editorSettings.global[key] : editorSettings.all[key];
}

let loaded: Promise<void> | null = null;

export function loadLangAssociations(force = false): Promise<void> {
  if (loaded && !force) return loaded;
  loaded = (async () => {
    try {
      // The workspace the browser has open, whose .vscode/settings.json counts
      // (not the served root's). Read here rather than imported from
      // lsp-control, which reaches this module through lang-detect.
      const ws = new URLSearchParams(location.search).get('folder') ?? '';
      const r = await fetch(`/api/lang-associations?workspace=${encodeURIComponent(ws)}`, { cache: 'no-store' });
      if (!r.ok) return;
      const body = (await r.json()) as { associations?: Record<string, string>; scrollbarSize?: number | null; editor?: { global?: Record<string, unknown>; languages?: Record<string, Record<string, unknown>>; all?: Record<string, unknown> }; errors?: { file: string; key?: string; error: string }[] };
      const rules: AssocRule[] = [];
      for (const [pattern, lang] of Object.entries(body.associations ?? {})) {
        try {
          rules.push({ pattern, lang, re: globToRegExp(pattern), baseOnly: !pattern.includes('/') });
        } catch { /* a pattern that is not a valid expression is skipped */ }
      }
      // Unchanged rules are not reassigned, so a refocus re-resolves nothing.
      const sig = (rs: AssocRule[]) => JSON.stringify(rs.map((r) => [r.pattern, r.lang]));
      if (sig(rules) !== sig(langAssoc.rules)) langAssoc.rules = rules;
      // The overview ruler's width, from VS Code's verticalScrollbarSize.
      const root = document.documentElement.style;
      if (body.scrollbarSize) root.setProperty('--gmd-ruler-w', `${body.scrollbarSize}px`);
      else root.removeProperty('--gmd-ruler-w');
      const ed = { global: body.editor?.global ?? {}, languages: body.editor?.languages ?? {}, all: body.editor?.all ?? {} };
      if (JSON.stringify(ed) !== JSON.stringify({ global: editorSettings.global, languages: editorSettings.languages, all: editorSettings.all })) {
        editorSettings.global = ed.global;
        editorSettings.languages = ed.languages;
        editorSettings.all = ed.all;
        // Editors that read these on their own schedule (inlay hints) ask again.
        window.dispatchEvent(new CustomEvent('gmd:inlay-hints-changed'));
      }
      langAssoc.errors = body.errors ?? [];
      for (const e of langAssoc.errors) console.warn(`language associations: ${e.file}: ${e.error}`);
    } catch { /* browser mode or offline: no associations */ }
  })();
  return loaded;
}
