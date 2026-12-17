#!/usr/bin/env node
// Decides whether a freshly generated LookML dictionary may be published, and whether it has anything new.
// Usage: node scripts/check-lookml-params.mjs <new.json> --bundled <file> [--previous <file>] [--report <file>]
//   --previous  the copy published now; leave it out, or name a missing file, when there is none
//   --report    the report of gen-lookml-params.mjs, shown in the summary
// Exit code 1 means: do not publish. In a GitHub workflow it also writes `changed` as an output and a job summary.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { MAX_BYTES, dictionaryProblems, lossProblems } from '../server/lookml/dictionary.mjs';

const text = { type: 'string' };
const { values: options, positionals: [file] } = parseArgs({ allowPositionals: true, options: { bundled: text, previous: text, report: text } });
if (!file || !options.bundled) throw new Error('usage: check-lookml-params.mjs <new.json> --bundled <file> [--previous <file>] [--report <file>]');

const read = (name) => JSON.parse(readFileSync(name, 'utf8'));
const next = read(file);
const bundled = read(options.bundled);
const previous = options.previous && existsSync(options.previous) ? read(options.previous) : null;
const report = options.report ? read(options.report) : {};

const problems = dictionaryProblems(next);
if (readFileSync(file).length > MAX_BYTES) problems.push(`larger than ${MAX_BYTES} bytes, editors would refuse it`);
// Losses are only worth counting in a file with the right shape.
if (!problems.length) {
  problems.push(...lossProblems(next, bundled).map((p) => `against the package: ${p}`));
  if (previous) problems.push(...lossProblems(next, previous).map((p) => `against the published copy: ${p}`));
}

/** The dates alone are no change. */
const content = ({ source, ...data }) => ({ ...data, source: { ...source, built: null, retrieved: null } });
const same = (a, b) => isDeepStrictEqual(content(a), content(b));
// Editors use the newer of two copies. A release built after the last publication, from older pages, would hide
// what was published, so then a fresh copy goes out although the published text is the same.
const hidden = previous && Date.parse(bundled.source.built ?? bundled.source.retrieved) > Date.parse(previous.source.built) && !same(next, bundled);
const changed = !problems.length && (!previous || !same(next, previous) || hidden);

// Names come from web pages: only harmless characters reach the summary.
const safe = (value) => String(value).replace(/[^\w .,:#@*/=>-]/g, '?').slice(0, 200);
const names = (data) => new Set(Object.entries(data.scopes ?? {}).flatMap(([scope, all]) => Object.keys(all).map((name) => `${scope} > ${name}`)));
const only = (a, b) => [...a].filter((name) => !b.has(name));
const section = (title, list = []) => (list.length ? ['', `### ${title}`, '', ...list.slice(0, 100).map((item) => `- \`${safe(item)}\``), ...(list.length > 100 ? [`- and ${list.length - 100} more`] : [])] : []);

const base = previous ?? bundled;
const verdict = problems.length ? 'Not published: the new dictionary failed the checks.' : changed ? 'The new dictionary is good and has changes.' : 'Nothing changed, nothing to publish.';
const summary = [
  '## LookML dictionary', '', verdict, '',
  `Compared with the ${previous ? 'published copy' : 'copy in the package'}: ${Object.keys(next.entries ?? {}).length} entries, was ${Object.keys(base.entries).length}.`,
  ...section('Problems', problems),
  ...section('In the docs but not in the dictionary: needs a line in scripts/lookml-params-extra.json', [...(report.unplaced ?? []), ...(report.noParent ?? [])]),
  ...section('Named in scripts/lookml-params-extra.json but not found in the docs', report.unresolved),
  ...section('Linked pages that no longer exist', report.notFetched),
  ...section('Added', problems.length ? [] : only(names(next), names(base))),
  ...section('Removed', problems.length ? [] : only(names(base), names(next))),
  '',
].join('\n');

console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
process.exitCode = problems.length ? 1 : 0;
