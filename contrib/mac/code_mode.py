"""Code mode replayer for the dispatch host (docs/CODE-MODE.md).

Interprets the same compiled scripts `phm codemode compile` writes under
<runs>/state/codemode/scripts: read-only gh/git probes plus a decision table.
replay() returns a result dict ("noop" settles the job with no model call,
"fallback" launches the agent as before) or None when no promoted script fits.
Fail-open: any error returns None and the job launches unchanged.
"""
import json
import os
import re
import time

GH_READ = {("pr", "view"), ("pr", "list"), ("run", "view"), ("run", "list")}
GIT_READ = {"log", "cat-file", "ls-tree", "merge-base", "rev-parse"}
DRIFT_DEMOTE = 3
_PH = re.compile(r"\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\}")


def read_only(argv):
    if not argv: return False
    if argv[0] == "gh": return len(argv) > 2 and (argv[1], argv[2]) in GH_READ
    if argv[0] == "git":
        sub = argv[3] if len(argv) > 3 and argv[1] == "-C" else (argv[1] if len(argv) > 1 else None)
        return sub in GIT_READ
    return False


def js_str(v):
    if v is True: return "true"
    if v is False: return "false"
    if v is None: return "null"
    if isinstance(v, float) and v.is_integer(): return str(int(v))
    return str(v)


def get_path(v, path):
    if not path: return v
    cur = v
    for k in path.split("."):
        if cur is None: return None
        if isinstance(cur, list) and k.isdigit(): cur = cur[int(k)] if int(k) < len(cur) else None
        elif isinstance(cur, dict): cur = cur.get(k)
        else: return None
    return cur


def fill(text, vars_, outputs=None):
    missing = []
    def sub(m):
        name = m.group(1)
        if name in vars_: return vars_[name]
        if "." in name:
            step, _, path = name.partition(".")
            v = get_path((outputs or {}).get(step), path)
            if isinstance(v, (str, int, float)) and not isinstance(v, bool): return js_str(v)
        missing.append(name); return ""
    out = _PH.sub(sub, text)
    return None if missing else out


def _num(x):
    try: return float(x)
    except (TypeError, ValueError): return float("nan")


def test_field(v, t, vars_):
    f = lambda x: fill(js_str(x), vars_) or "\x00"
    if "eq" in t and js_str(v) != f(t["eq"]): return False
    if "in" in t and js_str(v) not in [f(x) for x in t["in"]]: return False
    if "re" in t and not re.search(f(t["re"]), "" if v is None else js_str(v)): return False
    if "nre" in t and re.search(f(t["nre"]), "" if v is None else js_str(v)): return False
    if "gt" in t and not (_num(v) > _num(f(t["gt"]))): return False
    if "nonempty" in t:
        has = len(v) > 0 if isinstance(v, list) else (v is not None and js_str(v) != "")
        if has != t["nonempty"]: return False
    return True


def test_pred(v, pred, vars_):
    return all(test_field(get_path(v, k), t, vars_) for k, t in (pred or {}).items())


def eval_cond(c, outputs, vars_):
    v = get_path(outputs.get(c["step"]), c.get("path"))
    def grab(el):
        cap = c.get("capture")
        if not cap: return {}
        x = get_path(el, cap["field"])
        return {} if x is None else {cap["name"]: js_str(x)}
    if c["op"] == "value": return grab(v) if test_pred(v, c.get("test"), vars_) else None
    if not isinstance(v, list): return None
    if c["op"] == "some":
        for el in v:
            if test_pred(el, c.get("where"), vars_) and test_pred(el, c.get("test"), vars_): return grab(el)
        return None
    for el in v:
        if test_pred(el, c.get("where"), vars_):
            return grab(el) if test_pred(el, c.get("test"), vars_) else None
    return None


def extract_params(s, job, prompt):
    params, missing = {"job": job}, []
    for name, spec in s["params"].items():
        src = spec["from"]
        m = re.search(spec["re"], job if src == "job" else prompt if src == "prompt" else job + "\n" + prompt)
        v = m.group(spec.get("group", 1)) if m else spec.get("default")
        if v is None:
            if spec.get("required"): missing.append(name)
        else: params[name] = v
    return params, missing


def load_scripts(runs):
    d = os.path.join(runs, "state", "codemode", "scripts"); out = []
    try: names = sorted(os.listdir(d))
    except OSError: return out
    for n in names:
        if not re.fullmatch(r"[a-z0-9-]+\.json", n): continue
        try:
            with open(os.path.join(d, n)) as fh: s = json.load(fh)
            if s.get("schema") == "phantom.codemode-script/v1": out.append(s)
        except (OSError, ValueError): continue
    return out


def ledger_rows(runs, tail_bytes=262144):
    p = os.path.join(runs, "metrics", "codemode.jsonl"); rows = []
    try:
        with open(p, "rb") as fh:
            fh.seek(0, 2); size = fh.tell(); fh.seek(max(0, size - tail_bytes)); data = fh.read().decode("utf-8", "replace")
    except OSError: return rows
    for line in data.splitlines():
        try: rows.append(json.loads(line))
        except ValueError: continue
    return rows


def demoted(s, rows):
    mine = [r for r in rows if r.get("family") == s["family"] and r.get("version") == s["version"]][-DRIFT_DEMOTE:]
    return len(mine) == DRIFT_DEMOTE and all(r.get("drift") for r in mine)


def _clip(v):
    t = json.dumps(v)
    return t[:4000] + "\u2026" if len(t) > 4000 else v


def run_script(s, job, prompt, runner, clock=time.time):
    t0 = clock(); steps = []; outputs = {}
    params, missing = extract_params(s, job, prompt)
    def done(verdict, reason, drift=False):
        return {"schema": "phantom.codemode-replay/v1", "job": job, "family": s["family"], "version": s["version"],
                "verdict": verdict, "reason": reason, "drift": drift, "wallMs": max(0, int((clock() - t0) * 1000)),
                "steps": steps, "params": params, "facts": {k: _clip(v) for k, v in outputs.items()}}
    if missing: return done("fallback", "param_missing:" + ",".join(missing))
    for st in s["steps"]:
        argv = [fill(a, params, outputs) for a in st["argv"]]
        if any(a is None for a in argv): return done("fallback", "unresolved:" + st["id"], True)
        if not read_only(argv): return done("fallback", "refused_write:" + st["id"], True)
        s0 = clock()
        try:
            r = runner(argv, st["timeoutS"]); code, out = r.returncode, r.stdout or ""
        except Exception as e:
            code, out = None, ""
        steps.append({"id": st["id"], "exit": code, "ms": max(0, int((clock() - s0) * 1000)), "ok": code == 0})
        if code != 0: return done("fallback", "step_failed:" + st["id"], True)
        if st["parse"] == "json":
            try: outputs[st["id"]] = json.loads(out)
            except ValueError:
                steps[-1]["ok"] = False; return done("fallback", "unparseable:" + st["id"], True)
        else: outputs[st["id"]] = out
        for rule in s["rules"]:
            if not all(c["step"] in outputs for c in rule["when"]): continue
            caps = {}; ok = True
            for c in rule["when"]:
                got = eval_cond(c, outputs, dict(params, **caps))
                if got is None: ok = False; break
                caps.update(got)
            if ok:
                reason = fill(rule["reason"], dict(params, **caps), outputs)
                if reason is not None: return done("noop", reason)
    return done("fallback", "no_rule_matched")


def append_ledger(runs, res, s, now=None):
    b = (s.get("evidence") or {}).get("baseline") or {}
    row = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now or time.time())), "job": res["job"], "family": res["family"],
           "version": res["version"], "verdict": res["verdict"], "reason": res["reason"], "drift": res["drift"],
           "wallMs": res["wallMs"], "baselineWallS": b.get("medianEmptyWallS"), "baselineTokens": b.get("medianEmptyTokens"),
           "runner": "dispatchd"}
    p = os.path.join(runs, "metrics", "codemode.jsonl")
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "a") as fh: fh.write(json.dumps(row) + "\n")
    return row


def replay(job, prompt, runs, runner, record=True, clock=time.time):
    """-> result dict, or None (no promoted script, demoted, kill switch, or any error: launch as before)."""
    try:
        if os.path.exists(os.path.join(runs, "queue", "CODEMODE_OFF")): return None
        rows = ledger_rows(runs)
        for s in load_scripts(runs):
            if not re.search(s["match"], job): continue
            if s.get("status") != "promoted" or demoted(s, rows): return None
            res = run_script(s, job, prompt, runner, clock)
            if record: append_ledger(runs, res, s)
            return res
    except Exception:
        return None
    return None
