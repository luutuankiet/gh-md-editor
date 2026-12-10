// SQL function catalogs for hover in dbt models, one JSON file per warehouse dialect under ./functions/,
// built by scripts/gen-sql-functions.mjs (BigQuery) and scripts/gen-sql-functions-dialects.mjs (Snowflake, PostgreSQL):
// a DocCatalog { label, source, entries } (src/lib/hover-docs.ts) keyed by
// the lower-cased function name. Only the active dialect's file is read, on first request, and kept in memory.
// Dialects without a catalog answer entries: null and the editor shows no function hover.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'functions');
// adapter type (dbt profiles "type") to catalog file. Redshift stays unmapped: it forked from PostgreSQL 8 and
// lacks or changes much of the modern PostgreSQL function set, so the postgres catalog would mislead there.
const DIALECT = { bigquery: 'bigquery', snowflake: 'snowflake', postgres: 'postgres', postgresql: 'postgres' };
const cache = new Map();

export function sqlFunctions(adapterType) {
  const d = DIALECT[String(adapterType || '').toLowerCase()];
  if (!d) return { dialect: adapterType || null, entries: null };
  if (!cache.has(d)) {
    try { cache.set(d, JSON.parse(fs.readFileSync(path.join(DIR, d + '.json'), 'utf8'))); }
    catch { cache.set(d, { entries: null }); }
  }
  return { dialect: d, ...cache.get(d) };
}
