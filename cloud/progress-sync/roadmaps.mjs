// Roadmaps, progress, exercise links and daily check-ins. Storage only: frontier, readiness and
// suggestions are computed by the client from what these routes return. API contract: README.md.
//
// Firestore layout under users/{user}/:
//   roadmaps/{rid}                    one roadmap with its nodes inline (one read opens it)
//   maps/skills                       the user's own skill map, same shape as a roadmap; absent until first saved
//   progress/{rid}                    { roadmap, nodes: { <nodeId>: { state, at, source } } }
//   links/{nodeId}~{host}~{exId}      { key, node, host, exId, blueprint, result, tries, at }
//   checkins/{YYYY-MM-DD}             { date, energy, minutesPlanned, minutesDone, note, plan, summary, updatedAt }

const RID_RE = /^[a-z0-9-]{1,40}$/;
const NODE_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const HOST_RE = /^[a-z0-9-]{1,40}$/;
const EX_ID_RE = /^[a-f0-9]{16}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REF_SLUG_RE = /^[a-z0-9-]{1,80}$/;
const TAG_RE = /^[a-z0-9-]{1,32}$/;
const REF_NODE_RE = /^[A-Za-z0-9_-]{1,120}$/;

const RESERVED_IDS = new Set(['skills']); // the skill map has its own route: older clients add `skills` to the roadmap list themselves
const MAX_ROADMAP_BYTES = 512 * 1024;
const MAX_ROADMAP_BODY = 640 * 1024;
const MAX_NODES = 2000;
const MAX_NODE_ID = 200;
const MAX_LIST = 20;
const MAX_TAGS = 12;
const MAX_PROGRESS_ITEMS = 200;
const MAX_PROGRESS_NODES = 5000;
const MAX_LINK_NODES = 20;
const LINK_PAGE_DEFAULT = 500;
const LINK_PAGE_MAX = 1000;
const CHECKIN_PAGE_MAX = 400;
const CHECKIN_DEFAULT_DAYS = 90;

const NODE_KINDS = new Set(['milestone', 'topic', 'skill']);
const SOURCES = new Set(['builtin', 'agent', 'owner']);
const PRIORITIES = new Set(['core', 'optional', 'skip']);
const TAILORED_BY = new Set(['agent', 'owner']);
const PROGRESS_STATES = new Set(['done', 'learning', 'skip']);
const PROGRESS_SOURCES = new Set(['exercise', 'manual', 'agent']);
const LINK_RESULTS = new Set(['pass', 'fail', 'open']);

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/**
 * deps: { db, HttpError, readJson, send, userRef, charge(user, writes) }.
 * Returns handle(req, res, parts, url, user) -> true when it answered the request.
 */
export function roadmapRoutes({ db, HttpError, readJson, send, userRef, charge }) {
  const bad = (message) => new HttpError(400, message);

  // ---------- field checks ----------

  const text = (v, name, max, { required = false } = {}) => {
    if (v == null || v === '') {
      if (required) throw bad(`${name} is required`);
      return undefined;
    }
    if (typeof v !== 'string' || v.length > max) throw bad(`${name} must be a string up to ${max} chars`);
    return v;
  };

  const int = (v, name, min, max) => {
    if (v == null) return undefined;
    if (!Number.isInteger(v) || v < min || v > max) throw bad(`${name} must be an integer from ${min} to ${max}`);
    return v;
  };

  const nodeId = (v, name) => {
    if (typeof v !== 'string' || v.length > MAX_NODE_ID || !NODE_RE.test(v)) {
      throw bad(`${name} must be a dotted id like "sd.caching.cache-aside"`);
    }
    return v;
  };

  const nodeList = (v, name, max = MAX_LIST) => {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.length > max) throw bad(`${name} must be an array of at most ${max} ids`);
    return v.map((item, i) => nodeId(item, `${name}[${i}]`));
  };

  const tagList = (v, name) => {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.length > MAX_TAGS || !v.every((t) => typeof t === 'string' && TAG_RE.test(t))) {
      throw bad(`${name} must be up to ${MAX_TAGS} of [a-z0-9-]{1,32}`);
    }
    return v;
  };

  const isoTime = (v, name) => {
    if (v == null) return undefined;
    if (typeof v !== 'string' || v.length > 40 || Number.isNaN(Date.parse(v))) throw bad(`${name} must be an ISO timestamp`);
    return v;
  };

  const pathRid = (value) => {
    if (!RID_RE.test(value)) throw bad('roadmap id must match [a-z0-9-]{1,40}');
    return value;
  };

  const pathDate = (value, name = 'date') => {
    // Round-trips through Date so 2026-02-30 is refused.
    if (!DATE_RE.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
      throw bad(`${name} must be a real YYYY-MM-DD date`);
    }
    return value;
  };

  const dropUndefined = (obj) => {
    const out = {};
    for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value;
    return out;
  };

  // ---------- roadmaps ----------

  function cleanRef(raw, name) {
    if (raw == null) return undefined;
    if (!isObject(raw) || raw.site !== 'roadmap.sh') throw bad(`${name}.site must be "roadmap.sh"`);
    if (typeof raw.roadmap !== 'string' || !REF_SLUG_RE.test(raw.roadmap)) throw bad(`${name}.roadmap must be a roadmap slug`);
    if (typeof raw.node !== 'string' || !REF_NODE_RE.test(raw.node)) throw bad(`${name}.node must be a node id`);
    // A link reference only: no label or text from the other site is stored.
    return { site: 'roadmap.sh', roadmap: raw.roadmap, node: raw.node };
  }

  function cleanTailoring(raw, name) {
    if (raw == null) return undefined;
    if (!isObject(raw)) throw bad(`${name} must be an object`);
    if (!PRIORITIES.has(raw.priority)) throw bad(`${name}.priority must be core, optional or skip`);
    if (!TAILORED_BY.has(raw.by)) throw bad(`${name}.by must be agent or owner`);
    return dropUndefined({
      priority: raw.priority,
      note: text(raw.note, `${name}.note`, 280),
      by: raw.by,
      at: isoTime(raw.at, `${name}.at`) ?? new Date().toISOString(),
    });
  }

  function cleanNode(raw, i, rid) {
    const name = `nodes[${i}]`;
    if (!isObject(raw)) throw bad(`${name} must be an object`);
    const id = nodeId(raw.id, `${name}.id`);
    if (!id.startsWith(`${rid}.`)) throw bad(`${name}.id must start with "${rid}."`);
    if (!NODE_KINDS.has(raw.kind)) throw bad(`${name}.kind must be milestone, topic or skill`);
    if (typeof raw.order !== 'number' || !Number.isFinite(raw.order)) throw bad(`${name}.order must be a number`);
    return dropUndefined({
      id,
      title: text(raw.title, `${name}.title`, 200, { required: true }),
      kind: raw.kind,
      parent: raw.parent == null ? undefined : nodeId(raw.parent, `${name}.parent`),
      order: raw.order,
      blurb: text(raw.blurb, `${name}.blurb`, 280),
      about: text(raw.about, `${name}.about`, 600),
      tags: tagList(raw.tags, `${name}.tags`),
      prereqs: nodeList(raw.prereqs, `${name}.prereqs`),
      aliases: nodeList(raw.aliases, `${name}.aliases`),
      ref: cleanRef(raw.ref, `${name}.ref`),
      tailoring: cleanTailoring(raw.tailoring, `${name}.tailoring`),
    });
  }

  function cleanRoadmap(rid, body) {
    if (!isObject(body)) throw bad('body must be an object');
    if (body.id != null && body.id !== rid) throw bad('body.id must equal the roadmap id in the URL');
    const readVersion = body.version ?? 0;
    if (!Number.isInteger(readVersion) || readVersion < 0) throw bad('version must be the integer version you read (0 to create)');
    if (!SOURCES.has(body.source ?? 'agent')) throw bad('source must be builtin, agent or owner');
    if (!Array.isArray(body.nodes) || body.nodes.length > MAX_NODES) throw bad(`nodes must be an array of at most ${MAX_NODES}`);

    const nodes = body.nodes.map((raw, i) => cleanNode(raw, i, rid));
    const ids = new Set();
    for (const node of nodes) {
      if (ids.has(node.id)) throw bad(`node id ${node.id} appears twice`);
      ids.add(node.id);
    }
    // Every reference must point inside this roadmap, so the tree and prereq graph are closed.
    for (const node of nodes) {
      if (node.parent && (!ids.has(node.parent) || node.parent === node.id)) throw bad(`${node.id}: parent ${node.parent} is not a node of this roadmap`);
      for (const pre of node.prereqs ?? []) {
        if (!ids.has(pre) || pre === node.id) throw bad(`${node.id}: prereq ${pre} is not another node of this roadmap`);
      }
    }

    const roadmap = {
      id: rid,
      title: text(body.title, 'title', 200, { required: true }),
      summary: text(body.summary, 'summary', 500) ?? '',
      source: body.source ?? 'agent',
      nodeCount: nodes.length,
      nodes,
    };
    const bytes = Buffer.byteLength(JSON.stringify(roadmap), 'utf8');
    if (bytes > MAX_ROADMAP_BYTES) throw new HttpError(413, `roadmap is ${bytes} bytes, over the ${MAX_ROADMAP_BYTES} byte cap`);
    return { roadmap, readVersion };
  }

  const roadmapsCol = (user) => userRef(user).collection('roadmaps');
  const skillMapRef = (user) => userRef(user).collection('maps').doc('skills');
  const progressCol = (user) => userRef(user).collection('progress');
  const linksCol = (user) => userRef(user).collection('links');
  const checkinsCol = (user) => userRef(user).collection('checkins');

  async function listRoadmaps(user) {
    const snap = await roadmapsCol(user).select('id', 'title', 'summary', 'version', 'updatedAt', 'source', 'nodeCount').get();
    return { roadmaps: snap.docs.map((d) => d.data()) };
  }

  async function getRoadmap(user, rid) {
    const snap = await roadmapsCol(user).doc(rid).get();
    if (!snap.exists) throw new HttpError(404, 'roadmap not found');
    return snap.data();
  }

  async function putRoadmap(user, rid, body) {
    if (RESERVED_IDS.has(rid)) throw bad(`roadmap id "${rid}" is reserved: use /v1/skill-map`);
    return putVersioned(user, roadmapsCol(user).doc(rid), cleanRoadmap(rid, body));
  }

  // 404 means the user has no map of their own yet; the client then shows its starter copy.
  async function getSkillMap(user) {
    const snap = await skillMapRef(user).get();
    if (!snap.exists) throw new HttpError(404, 'no skill map saved yet');
    return snap.data();
  }

  const putSkillMap = (user, body) => putVersioned(user, skillMapRef(user), cleanRoadmap('skills', body));

  // Optimistic lock: the body carries the version it read; anything else is a 409 with the current one.
  async function putVersioned(user, ref, { roadmap, readVersion }) {
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? snap.get('version') ?? 0 : 0;
      if (current !== readVersion) return { conflict: current };
      const stored = { ...roadmap, version: current + 1, updatedAt: new Date().toISOString() };
      tx.set(ref, stored);
      return { version: stored.version, updatedAt: stored.updatedAt };
    });
    if (result.conflict != null) {
      return { status: 409, body: { error: `stale version: you sent ${readVersion}, stored is ${result.conflict}`, version: result.conflict } };
    }
    await charge(user, 1);
    return { status: 200, body: { ok: true, id: roadmap.id, nodeCount: roadmap.nodeCount, ...result } };
  }

  // Progress is a separate document, so deleting a roadmap (or a node from it) keeps progress.
  async function deleteRoadmap(user, rid) {
    const ref = roadmapsCol(user).doc(rid);
    if (!(await ref.get()).exists) throw new HttpError(404, 'roadmap not found');
    await ref.delete();
    await charge(user, 1);
    return { ok: true };
  }

  // ---------- progress ----------

  function cleanProgressItem(raw, name) {
    if (!isObject(raw)) throw bad(`${name} must be an object`);
    const node = nodeId(raw.node, `${name}.node`);
    const at = isoTime(raw.at, `${name}.at`) ?? new Date().toISOString();
    const keepNewer = raw.keepNewer === true;
    if (raw.state === null) return { node, entry: null, at, keepNewer };
    if (!PROGRESS_STATES.has(raw.state)) throw bad(`${name}.state must be done, learning, skip or null (clear)`);
    if (!PROGRESS_SOURCES.has(raw.source)) throw bad(`${name}.source must be exercise, manual or agent`);
    return { node, entry: { state: raw.state, at, source: raw.source }, at, keepNewer };
  }

  async function listProgress(user) {
    const snap = await progressCol(user).get();
    const progress = {};
    for (const d of snap.docs) progress[d.id] = d.get('nodes') ?? {};
    return { progress };
  }

  async function getProgress(user, rid) {
    const snap = await progressCol(user).doc(rid).get();
    return { roadmap: rid, nodes: snap.exists ? snap.get('nodes') ?? {} : {} };
  }

  // One body item `{node, state, source, at?, keepNewer?}` or `{items: [...]}`; state null clears the node.
  // `keepNewer` is for a mark sent late: it is dropped when the node was changed after `at`.
  // `cleared` remembers when a node was cleared, for that comparison only.
  async function postProgress(user, rid, body) {
    if (!isObject(body)) throw bad('body must be an object');
    const rawItems = Array.isArray(body.items) ? body.items : [body];
    if (rawItems.length === 0 || rawItems.length > MAX_PROGRESS_ITEMS) throw bad(`items must hold 1 to ${MAX_PROGRESS_ITEMS} entries`);
    const items = rawItems.map((raw, i) => cleanProgressItem(raw, Array.isArray(body.items) ? `items[${i}]` : 'body'));

    const ref = progressCol(user).doc(rid);
    const nodes = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const merged = { ...(snap.exists ? snap.get('nodes') ?? {} : {}) };
      const cleared = { ...(snap.exists ? snap.get('cleared') ?? {} : {}) };
      for (const { node, entry, at, keepNewer } of items) {
        const last = merged[node]?.at ?? cleared[node];
        if (keepNewer && last && Date.parse(last) > Date.parse(at)) continue;
        delete merged[node];
        delete cleared[node];
        if (entry) merged[node] = entry;
        else cleared[node] = at;
      }
      const keptClears = Object.fromEntries(Object.entries(cleared).sort(([, a], [, b]) => Date.parse(b) - Date.parse(a)).slice(0, MAX_PROGRESS_NODES));
      if (Object.keys(merged).length > MAX_PROGRESS_NODES) throw bad(`progress holds at most ${MAX_PROGRESS_NODES} nodes per roadmap`);
      // Whole-document set: node ids contain dots, which update() would read as field paths.
      tx.set(ref, { roadmap: rid, nodes: merged, cleared: keptClears, updatedAt: new Date().toISOString() });
      return merged;
    });
    await charge(user, 1);
    return { ok: true, roadmap: rid, nodes };
  }

  async function deleteProgress(user, rid) {
    await progressCol(user).doc(rid).delete();
    await charge(user, 1);
    return { ok: true };
  }

  // ---------- exercise links ----------

  const linkKey = (node, host, exId) => `${node}~${host}~${exId}`;

  function checkHost(value, name) {
    if (typeof value !== 'string' || !HOST_RE.test(value)) throw bad(`${name} must match [a-z0-9-]{1,40}`);
    return value;
  }

  function checkExId(value, name) {
    if (typeof value !== 'string' || !EX_ID_RE.test(value)) throw bad(`${name} must be 16 hex chars`);
    return value;
  }

  // Upserts one link per node. Re-posting the same exercise updates result, tries and at.
  async function postLinks(user, body) {
    if (!isObject(body)) throw bad('body must be an object');
    const nodes = nodeList(body.nodes, 'nodes', MAX_LINK_NODES);
    if (!nodes?.length) throw bad('nodes must list 1 to 20 node ids');
    const host = checkHost(body.host, 'host');
    const exId = checkExId(body.exId, 'exId');
    const result = body.result ?? 'open';
    if (!LINK_RESULTS.has(result)) throw bad('result must be pass, fail or open');
    const tries = int(body.tries, 'tries', 0, 100000) ?? 0;
    const at = isoTime(body.at, 'at') ?? new Date().toISOString();

    const batch = db.batch();
    const links = [...new Set(nodes)].map((node) => {
      const link = { key: linkKey(node, host, exId), node, host, exId, blueprint: `${host}~${exId}`, result, tries, at };
      batch.set(linksCol(user).doc(link.key), link);
      return link;
    });
    await batch.commit();
    await charge(user, links.length);
    return { ok: true, links };
  }

  // Exactly one filter: node, roadmap (every node under "<rid>.") or exercise ("<host>~<exId>").
  // Paged by key: pass the reply's `next` back as `after`.
  async function listLinks(user, url) {
    const q = url.searchParams;
    const limit = q.has('limit') ? Number(q.get('limit')) : LINK_PAGE_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > LINK_PAGE_MAX) throw bad(`limit must be 1 to ${LINK_PAGE_MAX}`);

    let query;
    if (q.has('exercise')) {
      const [host, exId, extra] = q.get('exercise').split('~');
      if (extra !== undefined) throw bad('exercise must be "<host>~<16 hex id>"');
      checkHost(host, 'exercise host');
      checkExId(exId, 'exercise id');
      // At most 20 links per exercise: one page, no cursor (an orderBy here would need a composite index).
      const snap = await linksCol(user).where('blueprint', '==', `${host}~${exId}`).limit(limit).get();
      return { links: snap.docs.map((d) => d.data()), next: null };
    } else {
      let prefix;
      if (q.has('node')) prefix = `${nodeId(q.get('node'), 'node')}~`;
      else if (q.has('roadmap')) prefix = `${pathRid(q.get('roadmap'))}.`;
      else throw bad('pass one of node, roadmap or exercise');
      // "\uf8ff" sorts after every character an id can hold, so this is a prefix range.
      query = linksCol(user).where('key', '>=', prefix).where('key', '<', `${prefix}\uf8ff`).orderBy('key');
    }
    if (q.has('after')) query = query.startAfter(text(q.get('after'), 'after', 400, { required: true }));
    const snap = await query.limit(limit).get();
    const links = snap.docs.map((d) => d.data());
    return { links, next: links.length === limit ? links[links.length - 1].key : null };
  }

  async function deleteLink(user, key) {
    const [node, host, exId, extra] = key.split('~');
    if (extra !== undefined) throw bad('link key must be "<nodeId>~<host>~<16 hex id>"');
    nodeId(node, 'link node');
    checkHost(host, 'link host');
    checkExId(exId, 'link exercise id');
    const ref = linksCol(user).doc(key);
    if (!(await ref.get()).exists) throw new HttpError(404, 'link not found');
    await ref.delete();
    await charge(user, 1);
    return { ok: true };
  }

  // ---------- check-ins ----------

  function cleanCheckin(date, body) {
    if (!isObject(body)) throw bad('body must be an object');
    return {
      date,
      energy: int(body.energy, 'energy', 1, 5) ?? null,
      minutesPlanned: int(body.minutesPlanned, 'minutesPlanned', 0, 1440) ?? null,
      minutesDone: int(body.minutesDone, 'minutesDone', 0, 1440) ?? null,
      note: text(body.note, 'note', 2000) ?? '',
      plan: nodeList(body.plan, 'plan', 10) ?? [],
      summary: text(body.summary, 'summary', 2000) ?? null,
      updatedAt: new Date().toISOString(),
    };
  }

  async function getCheckin(user, date) {
    const snap = await checkinsCol(user).doc(date).get();
    if (!snap.exists) throw new HttpError(404, 'no check-in for that date');
    return snap.data();
  }

  // PUT replaces the day whole; send every field you want kept.
  async function putCheckin(user, date, body) {
    const checkin = cleanCheckin(date, body);
    await checkinsCol(user).doc(date).set(checkin);
    await charge(user, 1);
    return { ok: true, checkin };
  }

  // Newest first. Defaults to the last 90 days.
  async function listCheckins(user, url) {
    const q = url.searchParams;
    const to = q.has('to') ? pathDate(q.get('to'), 'to') : new Date().toISOString().slice(0, 10);
    const from = q.has('from')
      ? pathDate(q.get('from'), 'from')
      : new Date(Date.parse(`${to}T00:00:00Z`) - CHECKIN_DEFAULT_DAYS * 86400000).toISOString().slice(0, 10);
    const snap = await checkinsCol(user)
      .where('date', '>=', from).where('date', '<=', to)
      .orderBy('date', 'desc').limit(CHECKIN_PAGE_MAX).get();
    return { from, to, checkins: snap.docs.map((d) => d.data()) };
  }

  // ---------- dispatch ----------

  return async function handle(req, res, parts, url, user) {
    const m = req.method;
    const [, area, a] = parts;
    const n = parts.length;
    const reply = (body) => (send(res, 200, body), true);

    if (area === 'roadmaps') {
      if (m === 'GET' && n === 2) return reply(await listRoadmaps(user));
      if (m === 'GET' && n === 3) return reply(await getRoadmap(user, pathRid(a)));
      if (m === 'PUT' && n === 3) {
        const rid = pathRid(a);
        const out = await putRoadmap(user, rid, await readJson(req, MAX_ROADMAP_BODY));
        send(res, out.status, out.body);
        return true;
      }
      if (m === 'DELETE' && n === 3) return reply(await deleteRoadmap(user, pathRid(a)));
    }
    if (area === 'skill-map' && n === 2) {
      if (m === 'GET') return reply(await getSkillMap(user));
      if (m === 'PUT') {
        const out = await putSkillMap(user, await readJson(req, MAX_ROADMAP_BODY));
        send(res, out.status, out.body);
        return true;
      }
    }
    if (area === 'progress') {
      if (m === 'GET' && n === 2) return reply(await listProgress(user));
      if (m === 'GET' && n === 3) return reply(await getProgress(user, pathRid(a)));
      if (m === 'POST' && n === 3) {
        const rid = pathRid(a);
        return reply(await postProgress(user, rid, await readJson(req)));
      }
      if (m === 'DELETE' && n === 3) return reply(await deleteProgress(user, pathRid(a)));
    }
    if (area === 'links') {
      if (m === 'GET' && n === 2) return reply(await listLinks(user, url));
      if (m === 'POST' && n === 2) return reply(await postLinks(user, await readJson(req)));
      if (m === 'DELETE' && n === 3) return reply(await deleteLink(user, a));
    }
    if (area === 'checkins') {
      if (m === 'GET' && n === 2) return reply(await listCheckins(user, url));
      if (m === 'GET' && n === 3) return reply(await getCheckin(user, pathDate(a)));
      if (m === 'PUT' && n === 3) {
        const date = pathDate(a);
        return reply(await putCheckin(user, date, await readJson(req)));
      }
    }
    return false;
  };
}

/** Delete the links pointing at one exercise (blueprint "<host>~<exId>") or every exercise of a host. */
export async function linksFor(userRef, user, { host, blueprint }) {
  const col = userRef(user).collection('links');
  const snap = blueprint ? await col.where('blueprint', '==', blueprint).select().get() : await col.where('host', '==', host).select().get();
  return snap.docs;
}
