// Base URL of the dbt routes for this window's workspace (?folder=): the server runs one dbt engine per
// workspace, so every /api/dbt call names it. The served root needs no segment.
const folder = new URLSearchParams(location.search).get('folder') ?? '';
export const DBT_API = '/api/dbt/' + (folder ? '@' + encodeURIComponent(folder) + '/' : '');
