import { mount } from 'svelte';
import App from '@gmd/components/App-server.svelte';
import '@gmd/app.css';
import './scrollbars.css';
import '@vscode/codicons/dist/codicon.css';
import './icons.css';
import 'markdown-it-github-alerts/styles/github-base.css';
import 'markdown-it-github-alerts/styles/github-colors-light.css';
import 'markdown-it-github-alerts/styles/github-colors-dark-class.css';
import { injectPreviewThemes } from '@gmd/lib/preview-theme';
import { tryHandoff } from '@gmd/lib/link-handoff';

// Same preview-theme injection contract as src/main.ts — the markdown
// cockpit's per-pane theming depends on both scoped stylesheets existing.
injectPreviewThemes();

// A link to a file (?file=) is first offered to a tab of this browser that
// already shows the same workspace; only when none takes it does this tab
// boot the IDE. `newtab=1` skips the offer.
function bootIde() {
  mount(App, { target: document.getElementById('app')! });
}

function handedOffNotice(file: string, folder: string) {
  const host = document.getElementById('app')!;
  host.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText = 'font:14px system-ui,sans-serif;padding:24px;color:#ccc;background:#1e1e1e;height:100vh;box-sizing:border-box';
  const msg = document.createElement('p');
  msg.textContent = `Opened ${file} in your other tab for ${folder || 'the root'}.`;
  const close = document.createElement('button');
  close.textContent = 'Close this tab';
  close.onclick = () => window.close();
  const here = document.createElement('button');
  here.textContent = 'Open here instead';
  here.style.marginLeft = '8px';
  here.onclick = () => {
    const u = new URL(location.href);
    u.searchParams.set('newtab', '1');
    location.replace(u.toString());
  };
  box.append(msg, close, here);
  host.append(box);
  document.title = `Opened in other tab: ${file}`;
}

const q = new URLSearchParams(location.search);
// ?dir= names a folder to reveal in the explorer; it is handed over the same way.
const dir = !q.has('file') && q.get('dir') !== null;
const file = q.get('file') ?? q.get('dir');
const hash = location.hash.replace(/^#/, '');
if (file !== null && q.get('newtab') !== '1') {
  const folder = q.get('folder') ?? '';
  const line = q.get('line') ?? (/^L\d+(-L?\d+)?$/i.test(hash) ? hash : null);
  void tryHandoff(folder, { file, line, dir }).then((taken) => {
    if (!taken) return bootIde();
    handedOffNotice(file, folder);
    // Allowed while this tab's history has one entry, which an opened link has.
    window.close();
  }, bootIde);
} else {
  bootIde();
}

