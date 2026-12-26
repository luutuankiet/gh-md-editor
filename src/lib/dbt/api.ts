// Base URL of the dbt routes for this window's workspace (?folder=): the server runs one dbt engine per
// workspace, so every /api/dbt call names it. The served root needs no segment.
const folder = new URLSearchParams(location.search).get('folder') ?? '';
export const DBT_API = '/api/dbt/' + (folder ? '@' + encodeURIComponent(folder) + '/' : '');
export const DBT_TOPIC = 'dbt:' + folder;

// Tabs name files relative to the served root, dbt names them relative to the workspace. The server
// translates paths in its JSON; text it relays verbatim (error messages) needs these.
const pre = folder.replace(/^\.\/+/, '').replace(/\/+$/, '');
export const toTabPath = (rel: string) => (!pre || rel.startsWith('/') ? rel : pre + '/' + rel);
export const toDbtPath = (p: string) => (pre && p.startsWith(pre + '/') ? p.slice(pre.length + 1) : p);
