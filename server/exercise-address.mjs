// What an exercise is called in a list, and the address that opens it. The one
// copy of both rules: the page (src/lib/exercise-link.ts), the command line and
// the copies sent to other hosts all call it. It imports nothing, so the
// browser can load it, and it knows no host: the caller passes the base address.

// The folder holding tmp/, else the one holding teaching-exercises/, as the
// server's projectOf decides it. '' means the served folder.
function projectOf(dir) {
  const holder = dir.replace(/\/?teaching-exercises\/[^/]+\/[^/]+$/, '');
  const dated = /^(?:(.*)\/)?tmp\/\d{8}$/.exec(holder);
  const project = dated ? (dated[1] || (holder.startsWith('/') ? '/' : '')) : holder;
  return project === '.' ? '' : project;
}

// ?folder=<project>&exercise=<which> for the exercise folder `dir`.
//
// Exercises in a dated tmp/ folder are named by their full path: another day can
// reuse the same topic and name later, and a short link saved in a note today
// would then open whichever the scan finds first. `full` forces the full path.
//
// An exercise that remembers its project (`item` from the server) opens there,
// also by full path: its own folder says nothing about the project. With that
// project gone from this disk, the exercise's folder is the workspace.
export function exerciseQuery(dir, { full = false, item = null } = {}) {
  const q = new URLSearchParams();
  if (item && (item.inHome || item.repo)) {
    const folder = item.repo && !item.repoMissing ? item.project ?? '' : dir;
    if (folder && folder !== '.') q.set('folder', folder);
    q.set('exercise', dir);
    return `?${q}`;
  }
  const project = projectOf(dir);
  const dated = /(?:^|\/)tmp\/\d{8}\/teaching-exercises\//.test(dir);
  if (project) q.set('folder', project);
  q.set('exercise', full || dated ? dir : dir.split('/').slice(-2).join('/'));
  return `?${q}`;
}

// A markdown link, or the plain title without an address.
export const titleLink = (title, url) => (url ? `[${title.replace(/[\\[\]]/g, '\\$&')}](${url})` : title);

// The address of an exercise on the host that holds it.
export function remoteHref(e, openUrl) {
  const holder = e.path.replace(/\/?teaching-exercises\/[^/]+\/[^/]+$/, '');
  const dated = /^(?:(.*)\/)?tmp\/\d{8}$/.exec(holder);
  const project = dated ? (dated[1] || '/') : holder;
  const q = new URLSearchParams();
  // In that host's exercise folder the path names no project: use the one the row
  // carries, else open the exercise's own folder.
  if (!dated && /\/\d{8}$/.test(holder)) {
    q.set('folder', e.project || e.path);
    q.set('exercise', e.path);
    return `${openUrl.replace(/\/+$/, '')}/?${q}`;
  }
  if (project) q.set('folder', project);
  // Named from the project on: the page that opens it drops a leading slash.
  q.set('exercise', project ? e.path.slice(project.length).replace(/^\/+/, '') : e.path);
  return `${openUrl.replace(/\/+$/, '')}/?${q}`;
}
