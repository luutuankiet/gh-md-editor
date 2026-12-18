// "Copy prompt" in the Chat panel: read the whole text the user has typed into
// a chat tool by a round trip through its own "edit in $EDITOR" key (Ctrl+G).
// The prompt on screen is wrapped, indented and cut to the visible rows, so the
// screen cannot give it back; the editor's buffer can.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 2000 }, (err, stdout) => resolve(err ? '' : stdout));
});

const VIM = /^(n?vim|vi|view|nvi)(\.\w+)?$/;
// Claude Code's scratch file for the prompt. Any other file is the user's own
// editing session, which is read but never saved or closed.
const PROMPT_FILE = /claude-prompt-/;
const CTRL_G = '\x07';
const LIMIT = 2 * 1024 * 1024;

async function ttyOf(pid) {
  const tty = (await run('ps', ['-o', 'tty=', '-p', String(pid)])).trim();
  return tty && !tty.startsWith('?') ? tty : null;
}

// The vim in the foreground of the terminal, if there is one.
async function findVim(tty) {
  for (const row of (await run('ps', ['-t', tty, '-o', 'stat=,args='])).split('\n')) {
    const [stat, cmd, ...args] = row.trim().split(/\s+/);
    if (stat?.includes('+') && cmd && VIM.test(path.basename(cmd))) return { args: args.join(' ') };
  }
  return null;
}

async function until(check, timeoutMs, every = 60) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(every);
  }
}

// nvim reads Esc and a key right behind it as Alt+key, hence the pause.
async function exCommand(write, cmd) {
  write('\x1b');
  await sleep(80);
  write(`:${cmd}\r`);
}

async function exportBuffer(write) {
  // The path is typed into vim, where % # and spaces mean something.
  const base = /^[\w./+-]+$/.test(os.tmpdir()) ? os.tmpdir() : '/tmp';
  const dir = await fs.mkdtemp(path.join(base, 'gmd-prompt-'));
  const file = path.join(dir, 'prompt.txt');
  try {
    // A second try, for keys an editor dropped while it was still starting.
    for (let attempt = 0; attempt < 2; attempt++) {
      // keepalt and noautocmd leave the alternate file and format-on-save alone.
      await exCommand(write, `silent! noautocmd keepalt write! ${file}`);
      let last = -1;
      const done = await until(async () => {
        const size = (await fs.stat(file).catch(() => null))?.size ?? -1;
        const steady = size >= 0 && size === last;
        last = size;
        return steady;
      }, 2000);
      if (done) return (await fs.readFile(file, 'utf8')).slice(0, LIMIT);
    }
    return null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * @param session a chat terminal: `pid`, and `pty.write`
 * @returns {Promise<{text: string, lines: number, closed: boolean}>}
 */
export async function copyPrompt(session) {
  const write = (d) => session.pty.write(d);
  const tty = await ttyOf(session.pid);
  if (!tty) throw new Error('this chat has no terminal to read');
  let vim = await findVim(tty);
  const opened = !vim;
  if (!vim) {
    write(CTRL_G);
    vim = await until(() => findVim(tty), 5000);
    // Nothing more is typed from here: it would land in the prompt.
    if (!vim) throw new Error('no vim opened for the prompt. Set EDITOR to vi, vim or nvim, and close any open menu in the chat');
    await sleep(150);
  }
  const raw = await exportBuffer(write);
  if (raw === null) throw new Error('vim did not hand over the prompt; it is still open in the chat');
  let closed = false;
  if (opened || PROMPT_FILE.test(vim.args)) {
    await exCommand(write, 'wq');
    closed = !!(await until(async () => !(await findVim(tty)), 2000));
  }
  const text = raw.replace(/\n$/, '');
  return { text, lines: text ? text.split('\n').length : 0, closed };
}
