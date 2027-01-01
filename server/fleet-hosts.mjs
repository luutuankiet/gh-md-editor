// Which synced hosts an answer covers and when each last reported: the `hosts:`
// line of `brief` and `search`, and the check of a name given with --host.

// hosts: [{host, lastSeenAt}] from the sync service, or null when not known;
// rows: exercise rows, which may name a host the list lacks. `hosts` in the
// answer is null when no other source than this host is known.
export function hostFacts({ host, hosts, rows, readAt = null, error = null }) {
  if (!hosts && !rows) return { host, hosts: null, readAt: null, error };
  const seen = new Map([[host, null]]);
  for (const row of rows ?? []) if (row?.host) seen.set(row.host, null);
  for (const h of hosts ?? []) if (h?.host) seen.set(h.host, Number.isFinite(Date.parse(h.lastSeenAt)) ? h.lastSeenAt : null);
  const names = [...seen.keys()].filter((name) => name !== host).sort();
  return { host, hosts: [host, ...names].map((name) => ({ host: name, ...(name === host && { this: true }), lastSeenAt: seen.get(name) })), readAt, error };
}

export function ago(time) {
  const minutes = Math.floor((Date.now() - Date.parse(time)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}

// `only`: what --host narrowed, in words, added at the end.
export function hostsLine(facts, only = '') {
  const known = facts.hosts ?? [{ host: facts.host, this: true }];
  const names = known.map((h) => (h.this ? `${h.host} (this)` : `${h.host} ${h.lastSeenAt ? ago(h.lastSeenAt) : 'last report not known'}`));
  const read = facts.hosts ? facts.readAt && `list read ${ago(facts.readAt)}` : 'other hosts not known';
  const notes = [];
  if (facts.olderServer) notes.push('other hosts not known: the running server is an older version');
  else if (facts.error) notes.push([`the sync service did not answer (${facts.error})`, read].filter(Boolean).join(', '));
  else if (facts.refreshing) notes.push([read, 'a newer one is loading'].filter(Boolean).join(', '));
  return [`hosts: ${names.join(', ')}`, ...notes, ...(only ? [only] : [])].join(' | ');
}

// Why `name` cannot be used with --host, or null. facts: null with sync off.
export function unknownHost(name, facts, thisHost) {
  if (!name || name === thisHost || facts?.hosts?.some((h) => h.host === name)) return null;
  const known = facts?.hosts?.map((h) => (h.this ? `${h.host} (this)` : h.host)) ?? [`${thisHost} (this)`];
  const why = !facts ? '; sync is off or not set up, so only this host is known'
    : facts.olderServer ? '; the running server is an older version and does not list the others'
      : facts.error ? '; the sync service did not answer, so others may be missing' : '';
  return `unknown host "${name}"; known hosts: ${known.join(', ')}${why}`;
}
