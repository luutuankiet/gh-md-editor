// dbt launch helpers: .env parsing, launch prefix splitting, secret redaction.
export function parseDotenv(text) {
  const out = {};
  for (let line of String(text).split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) continue;
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) {
      const dq = v[0] === '"';
      v = v.slice(1, -1);
      if (dq) v = v.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      const hash = v.search(/\s#/);
      if (hash >= 0) v = v.slice(0, hash).trim();
    }
    out[key] = v;
  }
  return out;
}

// POSIX-ish word split for a launch prefix such as: gcpx personal --  or  sh -c 'exec "$@"' sh
export function shellWords(s) {
  const words = [];
  let cur = '', inWord = false, q = null;
  for (let i = 0; i < String(s || '').length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') {
      if (c === '"') q = null;
      else if (c === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; inWord = true; continue; }
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; inWord = true; continue; }
    if (/\s/.test(c)) { if (inWord) { words.push(cur); cur = ''; inWord = false; } continue; }
    cur += c; inWord = true;
  }
  if (q) throw new Error('unterminated quote in launch prefix');
  if (inWord) words.push(cur);
  return words;
}

const SECRET_KEY = /(SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIAL|PRIVATE)/i;

// One precompiled alternation over every value worth hiding. Values shorter than 6 characters are skipped
// (they would redact ordinary words); longest first so a value containing another is hidden whole.
export function buildRedactor(fileEnv = {}, overrides = {}, baseEnv = {}) {
  const vals = new Set();
  const add = (v) => { if (typeof v === 'string' && v.length >= 6) vals.add(v); };
  for (const v of Object.values(fileEnv)) add(v);
  for (const v of Object.values(overrides)) add(v);
  for (const [k, v] of Object.entries(baseEnv)) if (SECRET_KEY.test(k)) add(v);
  if (!vals.size) return (s) => String(s);
  const esc = [...vals].sort((a, b) => b.length - a.length).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(esc.join('|'), 'g');
  return (s) => String(s).replace(re, '***');
}
