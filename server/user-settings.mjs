// Reads the user's settings.json, for the server and for the commands that work
// without one, so both accept the same file.
import { promises as fs } from 'node:fs';

// settings.json is JSONC: comments and trailing commas are allowed. Strings
// are skipped whole so a `//` inside a glob or URL survives.
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else out += c;
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  } catch (e) {
    // JSON.parse quotes the text around the mistake, which can be a password or
    // a key, and callers show this message on the page: keep only the place.
    const line = /\(line (\d+) column \d+\)/.exec(e.message)?.[1];
    throw new SyntaxError(line ? `check the commas and quotes near line ${line}` : 'check the commas and quotes');
  }
}

// A file that does not parse turns every key back to its default, which used
// to look like "chat is off" with nothing pointing at the typo; the reason now
// travels with the settings as `_error`. `shown` is the path to name in it.
export async function readSettingsFile(file, shown = file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? {} : { _error: `${shown}: ${e.message}` };
  }
  try {
    const v = parseJsonc(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { _error: `${shown} is not a JSON object` };
  } catch (e) {
    return { _error: `${shown} does not parse: ${e.message}` };
  }
}
