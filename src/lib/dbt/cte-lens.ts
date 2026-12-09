// "Preview CTE" as a CodeLens: a small link on its own row right above each top-level CTE of a dbt
// model, as the dbt VS Code extension draws it. Block widgets must come from a StateField (a view
// plugin cannot add rows), and the field re-scans the whole document on each change: model files are
// small and findCtes is a single linear pass.
import { StateField, type EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { findCtes } from './cte';

type Run = (name: string, view: EditorView) => void;

class LensWidget extends WidgetType {
  constructor(readonly name: string, readonly indent: number, readonly run: Run) { super(); }
  eq(o: LensWidget) { return o.name === this.name && o.indent === this.indent; }
  toDOM(view: EditorView) {
    const row = document.createElement('div');
    row.className = 'cm-dbt-lens';
    row.style.paddingLeft = this.indent + 'ch';
    const a = document.createElement('span');
    a.className = 'cm-dbt-lens-link';
    a.textContent = 'Preview CTE';
    a.title = 'Run the CTEs up to ' + this.name + ' and show its rows (row limit applies)';
    a.setAttribute('role', 'button');
    a.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
    a.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.run(this.name, view); });
    row.append(a);
    return row;
  }
  ignoreEvent() { return true; }
}

function build(state: EditorState, run: Run): DecorationSet {
  const f = findCtes(state.doc.toString());
  if (!f) return Decoration.none;
  const seen = new Set<number>();
  const out = [];
  for (const c of f.ctes) {
    const line = state.doc.lineAt(c.at);
    if (seen.has(line.from)) continue;
    seen.add(line.from);
    const indent = /^[ \t]*/.exec(line.text)![0].replace(/\t/g, ' '.repeat(state.tabSize)).length;
    out.push(Decoration.widget({ widget: new LensWidget(c.name, indent, run), block: true, side: -1 }).range(line.from));
  }
  return Decoration.set(out);
}

export function cteLens(run: Run): Extension {
  const field = StateField.define<DecorationSet>({
    create: (s) => build(s, run),
    update: (d, tr) => (tr.docChanged ? build(tr.state, run) : d),
    provide: (f) => EditorView.decorations.from(f),
  });
  return [field, EditorView.baseTheme({
    '.cm-dbt-lens': { color: '#999', userSelect: 'none' },
    '.cm-dbt-lens-link': { cursor: 'pointer', fontSize: '0.8em', fontFamily: 'system-ui, sans-serif' },
    '.cm-dbt-lens-link:hover': { color: '#4daafc', textDecoration: 'underline' },
  })];
}
