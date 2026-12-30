// Claude Code's conversation files, for the one purpose of deleting those that
// belong to an exercise. Any other harness stores chats somewhere this does
// not know, and they are reported as kept.
//
// An attempts file is plain text anyone can edit, so a session id in it proves
// nothing: a pasted id must never delete a real work session.
import { promises as fs, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || os.homedir(), '.claude');

// The folder the conversation started in. Later lines may name other folders
// (the session moved, or was resumed from elsewhere), so only the first counts.
async function firstCwd(file) {
  const input = createReadStream(file, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let row = null;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row?.cwd === 'string') return row.cwd;
    }
    return null;
  } catch {
    return null;
  } finally {
    input.destroy();
  }
}

// The conversation file of `id` when it provably belongs to the exercise whose
// real path is `exReal`, else null. Claude names the folder by replacing every
// other character with "-", so two exercises can share one: the recorded cwd
// is what tells them apart. `from`: the exercise's old paths. A chat from before
// a move lies in the new folder and still names the old one.
export async function ownedChatFile(exReal, id, from = []) {
  if (!UUID.test(id)) return null;
  const dir = path.join(claudeHome(), 'projects', exReal.replace(/[^A-Za-z0-9]/g, '-'));
  if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) return null;
  const file = path.join(dir, `${id}.jsonl`);
  const st = await fs.lstat(file).catch(() => null);
  if (!st?.isFile() || ![exReal, ...from].includes(await firstCwd(file))) return null;
  return { dir, file, bytes: (st.blocks ?? 0) * 512, bornMs: st.birthtimeMs };
}

// → bytes freed, or null when there was no file this exercise owns.
export async function deleteOwnedChat(exReal, id, from = []) {
  const own = await ownedChatFile(exReal, id, from);
  if (!own) return null;
  await fs.unlink(own.file);
  const side = path.join(own.dir, id);
  if ((await fs.lstat(side).catch(() => null))?.isDirectory()) await fs.rm(side, { recursive: true, force: true });
  await fs.rmdir(own.dir).catch(() => {}); // only when nothing else is in it
  return own.bytes;
}
