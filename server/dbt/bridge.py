# gh-md-editor dbt-core bridge: a long-lived dbt-core process that keeps the parsed manifest in memory.
# One JSON request per stdin line, one JSON reply per line on the protocol fd (the original stdout).
# Usage: python bridge.py --project-dir D [--profiles-dir D] [--target T] [--profile P] [--target-path P] [--log-path P]
import os, sys, json, time, argparse
T0 = time.time()
# Protocol channel: duplicate the real stdout, then point fd 1 at stderr so anything dbt (or a C extension,
# or a stray print) writes to stdout lands on stderr and can never corrupt the protocol.
_proto = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

import threading
_send_lock = threading.Lock()
def send(obj):
    # Preview replies come from worker threads; one line per reply, never interleaved.
    with _send_lock:
        _proto.write(json.dumps(obj, default=str) + "\n"); _proto.flush()

ap = argparse.ArgumentParser()
ap.add_argument("--project-dir", required=True); ap.add_argument("--profiles-dir")
ap.add_argument("--target"); ap.add_argument("--profile"); ap.add_argument("--target-path"); ap.add_argument("--log-path")
a = ap.parse_args()

import uuid, inspect, re
from argparse import Namespace
from copy import deepcopy
import dbt.version
from dbt.flags import set_from_args
from dbt.config.runtime import RuntimeConfig
from dbt.adapters.factory import register_adapter, get_adapter
from dbt.parser.manifest import ManifestLoader, process_node
from dbt.parser.sql import SqlBlockParser
from dbt.task.sql import SqlCompileRunner
from dbt.tracking import disable_tracking
T_IMPORT = time.time()

caps = {
    "SqlBlockParser.parse_remote": hasattr(SqlBlockParser, "parse_remote"),
    "SqlCompileRunner.compile": hasattr(SqlCompileRunner, "compile"),
    "ManifestLoader.get_full_manifest": hasattr(ManifestLoader, "get_full_manifest"),
    "process_node": callable(process_node),
}

def load():
    disable_tracking()
    try:
        from dbt_common.context import set_invocation_context
        set_invocation_context(os.environ)
    except ImportError:
        pass
    args = Namespace(project_dir=a.project_dir, profiles_dir=a.profiles_dir or a.project_dir, target=a.target,
                     profile=a.profile, threads=1, vars={}, target_path=a.target_path, log_path=a.log_path,
                     quiet=True, use_colors=False, partial_parse=True, static_parser=True, write_json=False,
                     send_anonymous_usage_stats=False, populate_cache=False, introspect=False, which="compile",
                     single_threaded=True, defer=False, state=None, favor_state=False, macro_debugging=False)
    set_from_args(args, None)
    # dbt reads flags off config.args in places (e.g. REQUIRE_RESOURCE_NAMES_WITHOUT_SPACES), so copy every
    # resolved global flag onto args, as the CLI's Flags object would carry them.
    from dbt.flags import get_flags
    for k, v in get_flags().__dict__.items():
        if k not in args.__dict__: args.__dict__[k] = v
    config = RuntimeConfig.from_args(args)
    try:
        from dbt.mp_context import get_mp_context
        register_adapter(config, get_mp_context())
    except ImportError:
        register_adapter(config)
    adapter = get_adapter(config)
    try:
        from dbt.context.providers import generate_runtime_macro_context
        adapter.set_macro_context_generator(generate_runtime_macro_context)
    except (ImportError, AttributeError):
        pass
    manifest = ManifestLoader.get_full_manifest(config)
    manifest.build_flat_graph()
    return config, adapter, manifest

try:
    config, adapter, manifest = load()
except BaseException as e:
    send({"event": "error", "error": {"type": type(e).__name__, "message": str(e)}})
    sys.exit(1)
T_READY = time.time()
by_path = {}
def index():
    by_path.clear()
    for n in manifest.nodes.values():
        p = getattr(n, "original_file_path", None)
        if p: by_path[p] = n
index()

exec_params = inspect.signature(adapter.execute).parameters
caps["adapter.execute.limit"] = "limit" in exec_params

INTROSPECT_METHODS = ("execute", "get_relation", "get_columns_in_relation", "list_relations_without_caching",
                     "list_relations", "list_schemas", "check_schema_exists")
_probe = {"on": False, "calls": [], "cache": None, "block": False}
_icache = {}

class IntrospectionBlocked(Exception):
    pass

def _wrap(name):
    real = getattr(adapter, name, None)
    if real is None: return
    def wrapped(*args, **kw):
        if not _probe["on"]: return real(*args, **kw)
        key = (name, repr(args), repr(sorted(kw.items())))
        if _probe["block"]:
            _probe["calls"].append({"method": name, "blocked": True})
            raise IntrospectionBlocked("live compile blocked a warehouse call: " + name)
        if _probe["cache"] and key in _icache:
            _probe["calls"].append({"method": name, "ms": 0, "cached": True}); return _icache[key]
        t = time.time(); r = real(*args, **kw)
        _probe["calls"].append({"method": name, "ms": round((time.time() - t) * 1000, 1)})
        if _probe["cache"]: _icache[key] = r
        return r
    setattr(adapter, name, wrapped)

def instrument():
    for m in INTROSPECT_METHODS: _wrap(m)
instrument()

# dbt names a package macro's file relative to its package ("in macro star (macros/sql/star.sql)"), so an
# error link would open a missing file. Rewrite those paths relative to the project dir when they live inside it.
_pkg_roots = None
_MACRO_REF = re.compile(r"macro (\w+) \(([^()\s]+)\)")
def _pkg_rel(pkg, rel):
    # Path of a package file relative to the project root, or None when it is outside (dbt's own macros).
    global _pkg_roots
    if pkg == config.project_name: return rel
    if _pkg_roots is None:
        try: _pkg_roots = {k: v.project_root for k, v in config.load_dependencies().items()}
        except Exception: _pkg_roots = {}
    root = _pkg_roots.get(pkg)
    if not root: return None
    r = os.path.relpath(os.path.join(root, rel), config.project_root)
    return None if r.startswith("..") else r.replace(os.sep, "/")

_files = {}
_JCOMMENT = re.compile(r"\{#.*?#\}", re.S)

def _macro_line(rel, name):
    # The {% macro name( %} tag itself, with Jinja {# #} comments blanked first (newlines kept), so a
    # commented-out copy or a doc line mentioning "macro name(" above the real one is never picked. SQL -- and
    # /* */ are not comments to Jinja: a {% macro %} tag inside one is live, and dbt parses it.
    text = _files.get((rel, "nocomment"))  # cleared with _files on every symbols build
    if text is None:
        text = _files[(rel, "nocomment")] = _JCOMMENT.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), "\n".join(_lines(rel)))
    hit = re.search(r"\{%-?\s*macro\s+" + re.escape(name) + r"\s*\(", text)
    if not hit and name.startswith("test_"):  # dbt stores {% test x(...) %} as the macro test_x
        hit = re.search(r"\{%-?\s*test\s+" + re.escape(name[5:]) + r"\s*\(", text)
    if hit: return text.count("\n", 0, hit.start()) + 1
    return _line_of(rel, r"macro\s+" + re.escape(name) + r"\s*\(")

def _lines(rel):
    lines = _files.get(rel)
    if lines is None:
        try:
            with open(os.path.join(config.project_root, rel), encoding="utf-8", errors="replace") as f: lines = f.read().split("\n")
        except Exception: lines = []
        _files[rel] = lines
    return lines

def _line_of(rel, pattern, start=0):
    if not rel: return 1
    lines = _lines(rel)
    rx = re.compile(pattern)
    for i in range(start, len(lines)):
        if rx.search(lines[i]): return i + 1
    return 1

_MACRO_SIG = re.compile(r"\{%-?\s*macro\s+(\w+)\s*\(([^)]*)\)")
def _sig(sql):
    m = _MACRO_SIG.search(sql or "")
    if not m: return None
    args = [a.strip() for a in m.group(2).split(",") if a.strip()]
    return {"params": args, "required": sum(1 for a in args if "=" not in a),
            "varargs": "varargs" in (sql or ""), "kwargs": "kwargs" in (sql or "")}

# adapter.dispatch('name', 'namespace'): resolved the way dbt's dispatch does (providers.py BaseDatabaseWrapper):
# packages from the dispatch: config in dbt_project.yml, else [root, namespace] for an installed package; then for each
# package the adapter prefixes (bigquery, parents, default). Package None means the root namespace; 'dbt' means every
# internal package (dbt plus the adapter's own), as in dbt's MacroNamespace.
_DISPATCH = re.compile(r"adapter\.dispatch\(\s*['\"](\w+)['\"]\s*(?:,\s*(?:macro_namespace\s*=\s*)?['\"](\w+)['\"])?")
def _dispatch(sql, deps, internal):
    m = _DISPATCH.search(sql or "")
    if not m: return None
    name, ns = m.group(1), m.group(2)
    if ns is None: pkgs = [None]
    else: pkgs = config.get_macro_search_order(ns) or ([config.project_name, ns] if ns in deps else [ns])
    try:
        from dbt.adapters.factory import get_adapter_type_names
        prefixes = get_adapter_type_names(config.credentials.type) + ["default"]
    except Exception: prefixes = [config.credentials.type, "default"]
    others = sorted({mm.package_name for mm in manifest.macros.values()} - set(internal) - {config.project_name})
    cands = []
    for p in pkgs:
        look = [config.project_name] + internal + others if p is None else internal if p == "dbt" else [p]
        for pre in prefixes:
            for lp in look:
                uid = "macro." + lp + "." + pre + "__" + name
                if uid in manifest.macros:
                    if uid not in cands: cands.append(uid)
                    break
    return {"name": name, "ns": ns, "impl": cands[0] if cands else None, "cands": cands}

def _symbols():
    _files.clear()
    children = {}
    for n in manifest.nodes.values():
        for p in (getattr(getattr(n, "depends_on", None), "nodes", None) or []): children[p] = children.get(p, 0) + 1
    models = []
    for uid, n in manifest.nodes.items():
        rt = str(n.resource_type).split(".")[-1].lower()
        if rt not in ("model", "seed", "snapshot"): continue
        rel = _pkg_rel(n.package_name, n.original_file_path)
        models.append({"id": uid, "name": n.name, "pkg": n.package_name, "type": rt, "v": getattr(n, "version", None),
                       "latest": getattr(n, "latest_version", None), "path": rel, "line": 1,
                       "desc": (n.description or "")[:400], "mat": getattr(n.config, "materialized", None),
                       "cols": len(n.columns or {}), "parents": len(n.depends_on.nodes or []), "children": children.get(uid, 0),
                       "macros": list(getattr(n.depends_on, "macros", None) or [])})
    sources = []
    for uid, s in manifest.sources.items():
        rel = _pkg_rel(s.package_name, s.original_file_path)
        start = _line_of(rel, r"name:\s*['\"]?" + re.escape(s.source_name) + r"['\"]?\s*$") - 1
        sources.append({"id": uid, "source": s.source_name, "name": s.name, "pkg": s.package_name, "path": rel,
                        "line": _line_of(rel, r"name:\s*['\"]?" + re.escape(s.name) + r"['\"]?\s*$", start),
                        "desc": (s.description or "")[:400], "sdesc": (getattr(s, "source_description", "") or "")[:400],
                        "cols": len(s.columns or {}), "children": children.get(uid, 0)})
    macros = []
    try: deps = set(config.load_dependencies().keys())
    except Exception: deps = set()
    try:
        from dbt.adapters.factory import get_adapter_package_names
        internal = list(get_adapter_package_names(config.credentials.type))
    except Exception: internal = ["dbt"]
    for uid, m in manifest.macros.items():
        rel = _pkg_rel(m.package_name, m.original_file_path)
        sig = _sig(m.macro_sql)
        item = {"id": uid, "name": m.name, "pkg": m.package_name, "path": rel,
                "line": _macro_line(rel, m.name) if rel else 1,
                "desc": (m.description or "")[:400], "sig": sig,
                "calls": list(getattr(m.depends_on, "macros", None) or [])}
        d = _dispatch(m.macro_sql, deps, internal)
        if d: item["dispatch"] = d
        macros.append(item)
    return {"project": config.project_name, "models": models, "sources": sources, "macros": macros}

def _fix_paths(msg):
    global _pkg_roots
    def sub(m):
        global _pkg_roots
        for mac in manifest.get_macros_by_name().get(m.group(1), []):
            if mac.original_file_path != m.group(2) or mac.package_name == config.project_name: continue
            if _pkg_roots is None:
                try: _pkg_roots = {k: v.project_root for k, v in config.load_dependencies().items()}
                except Exception: _pkg_roots = {}
            root = _pkg_roots.get(mac.package_name)
            if not root: continue
            rel = os.path.relpath(os.path.join(root, m.group(2)), config.project_root)
            if not rel.startswith(".."): return "macro %s (%s)" % (m.group(1), rel.replace(os.sep, "/"))
        return m.group(0)
    try: return _MACRO_REF.sub(sub, msg)
    except Exception: return msg

def _inc_sql(flag):
    return "{% macro is_incremental() %}{{ return(" + ("True" if flag else "False") + ") }}{% endmacro %}"

def compile_text(text, path, incremental=None, cache=False, block=False):
    # incremental True/False forces is_incremental() for this compile only. The macro objects are shared by
    # manifest.macros, manifest._macros_by_name and every context namespace, so mutate macro_sql in place on
    # every macro named is_incremental (dbt's and any project or package override); dbt_common's template
    # cache is keyed by macro_sql text, so the swapped text compiles to its own template and back again.
    patched = []
    if incremental is not None:
        for m in manifest.get_macros_by_name().get("is_incremental", []):
            patched.append((m, m.macro_sql)); m.macro_sql = _inc_sql(incremental)
    _probe.update(on=True, calls=[], cache=cache, block=block)
    try:
        sql = _compile_text(text, path)
        return {"sql": sql, "introspection": _probe["calls"]}
    except Exception as e:
        # Block mode: dbt wraps IntrospectionBlocked in its own compilation error, so report the blocked
        # methods from the probe instead of the wrapped message alone.
        blocked = sorted({c["method"] for c in _probe["calls"] if c.get("blocked")})
        if blocked: return {"sql": None, "blocked": blocked, "error": _fix_paths(str(e)), "introspection": _probe["calls"]}
        ln = None if re.search(r"\bline \d+", str(e)) else _template_line(e)
        if ln: raise type(type(e).__name__, (Exception,), {})("%s (line %d)" % (e, ln)) from None
        raise
    finally:
        _probe["on"] = False
        for m, s in patched: m.macro_sql = s

def _template_line(e):
    # A runtime error in the Jinja (division by zero, a bad attribute) carries no "line N" in dbt's message.
    # Jinja rewrites tracebacks so a frame named <template> carries the template line; the outermost such frame
    # of the original exception is the compiled text itself (inner ones are macros it called).
    seen = set()
    while e is not None and id(e) not in seen:
        seen.add(id(e)); orig = e; e = e.__cause__ or e.__context__
    tb = orig.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename == "<template>": return tb.tb_lineno
        tb = tb.tb_next
    return None

def _compile_text(text, path):
    orig = by_path.get(path) if path else None
    name = "gmd_" + uuid.uuid4().hex[:12]
    node = SqlBlockParser(config, manifest, config).parse_remote(text, name)
    try:
        if orig is not None:
            node.config = deepcopy(orig.config)
            if node.config.materialized == "incremental":
                node.schema, node.database, node.alias = orig.schema, orig.database, orig.alias
        process_node(config, manifest, node)
        # Keep the "master" connection acquired across compiles: connection_named() releases on exit, and the
        # BigQuery adapter's close() resolves the lazy handle first, building a client (service-account key
        # parse, about 40 ms) only to close it. The handle stays lazy, so no warehouse call is made here.
        adapter.acquire_connection("master")
        runner = SqlCompileRunner(config, adapter, node, 1, 1)
        compiled = runner.compile(manifest)
        return compiled.compiled_code
    finally:
        manifest.nodes.pop(node.unique_id, None)

_COMMENTS = re.compile(r"/\*.*?\*/|--[^\n]*", re.S)
def show(sql, limit, max_bytes=0):
    # Preview: runs on a worker thread with its own "preview" connection, so the stdin loop stays free
    # for a "cancel" op (adapter.cancel_open_connections cancels jobs of every thread but the caller's).
    # Only a single SELECT or WITH query is sent, wrapped in a row limit; no hooks run.
    body = _COMMENTS.sub("", sql).strip().rstrip(";").strip()
    if not re.match(r"(\(|select\b|with\b)", body, re.I) or ";" in body:
        raise ValueError("Preview runs a single SELECT or WITH query only")
    q = f"select * from (\n{body}\n) as gmd_preview limit {int(limit) + 1}"
    with adapter.connection_named("preview"):
        est = None
        if config.credentials.type == "bigquery":
            from google.cloud import bigquery
            client = adapter.connections.get_thread_connection().handle
            est = client.query(q, job_config=bigquery.QueryJobConfig(dry_run=True, use_query_cache=False)).total_bytes_processed
            if max_bytes and est and est > max_bytes:
                return {"needsConfirm": True, "bytes": est}
        resp, table = adapter.execute(q, auto_begin=False, fetch=True)
        total = None
        if len(table.rows) > limit:
            # "500 of N rows": a count over the same query; never scans more than the preview itself.
            try:
                _, ct = adapter.execute(f"select count(*) as n from (\n{body}\n) as gmd_count", auto_begin=False, fetch=True)
                total = int(ct.rows[0][0])
            except Exception:
                total = None
    cols = [{"name": n, "type": type(t).__name__} for n, t in zip(table.column_names, table.column_types)]
    rows = [[v if isinstance(v, (int, float, str, bool, type(None))) else str(v) for v in r] for r in table.rows]
    return {"columns": cols, "rows": rows[:limit], "truncated": len(rows) > limit, "total": total, "bytes": est, "adapter_response": str(resp)}

def _show_job(rid, req, t):
    try:
        sql = req["sql"]
        res = show(sql, int(req.get("limit", 500)), int(req.get("maxBytes") or 0))
        res["ms"] = round((time.time() - t) * 1000, 1)
        send({"id": rid, "ok": True, "result": res})
    except Exception as e:
        send({"id": rid, "ok": False, "error": {"type": type(e).__name__, "message": _fix_paths(str(e))}, "ms": round((time.time() - t) * 1000, 1)})

def _counts():
    c = {}
    for n in manifest.nodes.values():
        k = str(getattr(n, "resource_type", "node")).split(".")[-1].lower(); c[k] = c.get(k, 0) + 1
    c["source"] = len(manifest.sources); c["macro"] = len(manifest.macros)
    return c

def _targets():
    # Target names of the active profile, for the run-mode Target picker. Best effort: [] on any failure.
    try:
        from dbt.config.profile import read_profile
        from dbt.flags import get_flags
        raw = read_profile(getattr(get_flags(), "PROFILES_DIR", None) or a.profiles_dir or a.project_dir)
        return sorted(((raw or {}).get(config.profile_name) or {}).get("outputs", {}).keys())
    except Exception:
        return []

send({"event": "ready", "targets": _targets(), "dbtVersion": dbt.version.__version__, "adapterType": config.credentials.type,
      "project": config.project_name, "nodes": len(manifest.nodes), "caps": caps, "python": sys.executable,
      "profile": config.profile_name, "target": config.target_name, "targetPath": config.target_path,
      "counts": _counts(),
      "importMs": round((T_IMPORT - T0) * 1000), "loadMs": round((T_READY - T_IMPORT) * 1000)})

_selg = None  # (manifest, linked dbt Graph) for the select op, rebuilt when the manifest is reloaded
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    req = json.loads(line); rid = req.get("id"); t = time.time()
    try:
        op = req["op"]
        if op == "compile": res = compile_text(req["text"], req.get("path"), req.get("incremental"), bool(req.get("cache")), bool(req.get("block")))
        elif op == "graph":
            # Lineage payload: every node, source, exposure, metric and semantic model with its parents.
            t0 = time.time(); g = []
            for coll in ("nodes", "sources", "exposures", "metrics", "semantic_models", "saved_queries", "unit_tests"):
                for uid, n in (getattr(manifest, coll, None) or {}).items():
                    dep = getattr(getattr(n, "depends_on", None), "nodes", None) or []
                    item = {"id": uid, "type": str(getattr(n, "resource_type", coll)), "name": getattr(n, "name", ""),
                            "path": getattr(n, "original_file_path", ""), "parents": list(dep)}
                    mat = getattr(getattr(n, "config", None), "materialized", None)
                    if mat: item["mat"] = str(mat)
                    tags = getattr(n, "tags", None)
                    if tags: item["tags"] = [str(t) for t in tags][:12]
                    if coll == "sources": item["src"] = getattr(n, "source_name", "")
                    if getattr(n, "label", None): item["label"] = str(n.label)
                    if req.get("descriptions"): item["description"] = getattr(n, "description", "") or ""
                    g.append(item)
            res = {"graph": g, "buildMs": round((time.time() - t0) * 1000, 1)}
        elif op == "select":
            # Lineage selector, evaluated by dbt's own NodeSelector so --select/--exclude match `dbt ls`:
            # set operators, every method, graph operators, indirect test selection, selectors.yml.
            from dbt.graph import Graph, NodeSelector, parse_difference
            from dbt.compilation import Linker
            if _selg is None or _selg[0] is not manifest:
                lk = Linker(); lk.link_graph(manifest); _selg = (manifest, Graph(lk.graph))
            spec = parse_difference([req["select"]] if req.get("select") else None, [req["exclude"]] if req.get("exclude") else None)
            ids = NodeSelector(_selg[1], manifest, selectors=getattr(config, "selectors", None)).get_selected(spec, warn_on_no_nodes=False)
            res = {"ids": sorted(ids)}
        elif op == "symbols":
            # Language index for Cmd+click, hover and static checks: models, sources, macros with file and line.
            t0 = time.time(); res = _symbols(); res["buildMs"] = round((time.time() - t0) * 1000, 1)
        elif op == "clear_icache": _icache.clear(); res = {"cleared": True}
        elif op == "defer":
            # {statePath, favorState} attaches defer_relation from a state manifest; {statePath: null} turns defer off.
            if req.get("statePath"):
                from pathlib import Path
                from dbt.contracts.state import PreviousState
                prev = PreviousState(Path(req["statePath"]), Path(config.target_path), Path(config.project_root))
                if prev.manifest is None: raise ValueError("no manifest.json under " + req["statePath"])
                manifest.merge_from_artifact(prev.manifest)
                config.args.defer = True; config.args.favor_state = bool(req.get("favorState"))
            else:
                config.args.defer = False
            res = {"defer": config.args.defer, "favorState": getattr(config.args, "favor_state", False)}
        elif op == "show":
            if "{{" in req["sql"] or "{%" in req["sql"]: req["sql"] = compile_text(req["sql"], req.get("path"))["sql"]
            threading.Thread(target=_show_job, args=(rid, req, t), daemon=True).start(); continue
        elif op == "cancel":
            names = adapter.cancel_open_connections()
            print("[bridge] cancel requested; closed connections: " + ", ".join(names or []), file=sys.stderr, flush=True)
            res = {"cancelled": names}
        elif op == "reparse":
            if req.get("full"):
                # After a git checkout: drop partial parse state so the next load is a full parse.
                pp = os.path.join(getattr(config, "project_target_path", None) or os.path.join(config.project_root, config.target_path), "partial_parse.msgpack")
                if os.path.exists(pp): os.remove(pp)
            config, adapter, manifest = load(); index(); instrument(); _icache.clear(); res = {"nodes": len(manifest.nodes), "counts": _counts()}
        elif op == "exit": send({"id": rid, "ok": True}); break
        else: raise ValueError("unknown op " + op)
        res["ms"] = round((time.time() - t) * 1000, 1)
        send({"id": rid, "ok": True, "result": res})
    except Exception as e:
        send({"id": rid, "ok": False, "error": {"type": type(e).__name__, "message": _fix_paths(str(e))}, "ms": round((time.time() - t) * 1000, 1)})
