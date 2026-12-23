// The practice space's grader: compares one word, never runs what was typed.
// The grade route reads the verdict from a `type: result` line.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.env.GMD_EXERCISE_DIR || process.cwd();
const EXPECTED = {
  '01-fill-the-gap': /\bwhere you\s+are\b/i,
  '02-one-step-up': /\binside a\s+skill\b/i,
  '03-pick-the-next-one': /\bwhat comes\s+next\b/i,
  '04-leave-a-trace': /\byour later\s+self\b/i,
};
let text = '';
try { text = fs.readFileSync(path.join(dir, 'ex.md'), 'utf8'); } catch { /* a missing file is a retry */ }
const pass = EXPECTED[path.basename(dir)]?.test(text) ?? false;
const result = JSON.stringify({ verdict: pass ? 'pass' : 'retry', message: pass ? 'Right.' : 'Not yet. Read the sentence once more.' });
console.log(JSON.stringify({ type: 'result', result }));
