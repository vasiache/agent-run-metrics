#!/usr/bin/env python3
"""Timeline of one Claude Code session from the local transcript (read-only).

Companion to run_timeline.py (OpenCode): same CLI surface and the same
agent_session_* push metrics, but the source is Claude Code's transcript
JSONL (~/.claude/projects/<cwd>/<session>.jsonl) instead of a SQLite DB.
"""
import argparse, csv, json, os, sys
from datetime import datetime

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "common"))
from agent_metrics import push_summary  # noqa: E402

DEFAULT_PROJECTS = os.path.expanduser("~/.claude/projects")
EDIT_TOOLS = {"Edit", "Write", "NotebookEdit"}


def ts(ms):
    if ms is None:
        return ""
    return datetime.fromtimestamp(ms / 1000).strftime("%H:%M:%S")


def list_sessions(project_dir):
    rows = []
    for root, _, files in os.walk(project_dir):
        for f in files:
            if not f.endswith(".jsonl"):
                continue
            p = os.path.join(root, f)
            rows.append((os.path.getmtime(p), p))
    rows.sort(reverse=True)
    for mtime, p in rows[:20]:
        sid = os.path.basename(p)[:-6]
        print(f"{sid}  {datetime.fromtimestamp(mtime):%Y-%m-%d %H:%M}  {os.path.dirname(p)}")


def load_events(path):
    """Assistant turns and tool calls from a transcript. Skips malformed
    lines. The transcript writes each content block as its own line sharing
    one message id: usage is counted once per id, tool blocks are deduped
    per block."""
    ev, seen_msgs, seen_blocks = [], set(), set()
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") != "assistant":
                continue
            msg = e.get("message") or {}
            mid = msg.get("id")
            dup = bool(mid) and mid in seen_msgs
            if mid:
                seen_msgs.add(mid)
            if not dup:
                u = msg.get("usage") or {}
                t = int((u.get("input_tokens") or 0) + (u.get("output_tokens") or 0)
                        + (u.get("cache_read_input_tokens") or 0)
                        + (u.get("cache_creation_input_tokens") or 0)
                        + ((u.get("output_tokens_details") or {}).get("thinking_tokens") or 0))
                ts_ms = int(datetime.fromisoformat(e["timestamp"].replace("Z", "+00:00")).timestamp() * 1000) \
                    if e.get("timestamp") else None
                ev.append({"t": ts_ms, "kind": "turn", "tokens": t,
                           "detail": f"{msg.get('model', '')} ({t} tok)"})
            for b in msg.get("content") or []:
                if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name"):
                    bk = (mid, b["name"], json.dumps(b.get("input"), sort_keys=True))
                    if bk in seen_blocks:
                        continue
                    if mid:
                        seen_blocks.add(bk)
                    ev.append({"t": ts_ms, "kind": "tool", "tokens": 0, "detail": b["name"]})
                    if b["name"] == "Skill":
                        skill = (b.get("input") or {}).get("skill")
                        if skill:
                            ev.append({"t": ts_ms, "kind": "skill", "tokens": 0, "detail": skill})
                    if b["name"] in ("Task", "Agent"):
                        st = (b.get("input") or {}).get("subagent_type") \
                            or (b.get("input") or {}).get("name") or "unknown"
                        ev.append({"t": ts_ms, "kind": "spawn", "tokens": 0, "detail": st})
    ev.sort(key=lambda e: (e["t"] or 0))
    cum = 0
    for e in ev:
        cum += e["tokens"]
        e["cum"] = cum
    return ev


def summarize(ev):
    turns = [e for e in ev if e["kind"] == "turn"]
    tools = [e for e in ev if e["kind"] == "tool"]
    res = {"total_tokens": sum(e["tokens"] for e in turns),
           "turns": len(turns), "tool_calls": len(tools),
           "edits": sum(1 for e in tools if e["detail"] in EDIT_TOOLS)}
    if ev:
        res["duration_min"] = round(((ev[-1]["t"] or 0) - (ev[0]["t"] or 0)) / 60000, 1)
    return res


def esc(s):
    return str(s).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def load_subagents(transcript_path):
    """Per-subagent summaries from <sid>/subagents/agent-*.jsonl next to the
    transcript. Each entry: {agent, description, tokens, tool_calls, duration_min}.
    Missing dir (session spawned none) -> []."""
    sid = os.path.basename(transcript_path)[:-6]
    sub_dir = os.path.join(os.path.dirname(transcript_path), sid, "subagents")
    if not os.path.isdir(sub_dir):
        return []
    out = []
    for f in sorted(os.listdir(sub_dir)):
        if not (f.startswith("agent-") and f.endswith(".jsonl")):
            continue
        p = os.path.join(sub_dir, f)
        agent, description = "unknown", None
        try:
            with open(p[:-6] + ".meta.json", encoding="utf-8") as mf:
                meta = json.load(mf)
            agent = str(meta.get("agentType") or agent)
            description = meta.get("description") and str(meta["description"])
        except (OSError, ValueError):
            pass  # unnamed agent
        ev = load_events(p)
        res = summarize(ev)
        res.update(agent=agent, description=description)
        out.append(res)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--projects", default=DEFAULT_PROJECTS, help="~/.claude/projects dir")
    ap.add_argument("--list", action="store_true", help="list recent sessions")
    ap.add_argument("--session", help="session id (default: most recently modified)")
    ap.add_argument("--out", default="run", help="output file prefix")
    ap.add_argument("--metrics-endpoint", help="metrics endpoint URL, pushes the session summary")
    ap.add_argument("--token", help="bearer token (or AGENT_METRICS_TOKEN env)")
    ap.add_argument("--label", action="append", default=[],
                    help="metrics label: key=value")
    ap.add_argument("--runtime", default="claude-code", help="runtime label")
    a = ap.parse_args()

    if a.list:
        return list_sessions(a.projects)

    if a.session:
        matches = []
        for root, _, files in os.walk(a.projects):
            for f in files:
                if f[:-6] == a.session or f == a.session:
                    matches.append(os.path.join(root, f))
        if not matches:
            sys.exit(f"session not found: {a.session}")
        path = matches[0]
    else:
        best = max((os.path.join(root, f) for root, _, fs in os.walk(a.projects)
                    for f in fs if f.endswith(".jsonl")),
                   key=os.path.getmtime, default=None)
        if not best:
            sys.exit(f"no transcripts under {a.projects}")
        path = best
    sid = os.path.basename(path)[:-6]

    ev = load_events(path)
    res = summarize(ev)
    subagents = load_subagents(path)

    if a.metrics_endpoint:
        try:
            push_summary(res, sid, a.metrics_endpoint, label=a.label, runtime=a.runtime,
                         token=a.token or os.environ.get("AGENT_METRICS_TOKEN"))
        except OSError as e:
            # keep the report files even when the push endpoint is unreachable
            print(f"WARNING: push failed: {e}", file=sys.stderr)

    with open(f"{a.out}.timeline.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["time", "kind", "tokens", "cum_tokens", "detail"])
        for e in ev:
            w.writerow([ts(e["t"]), e["kind"], e["tokens"], e["cum"], e["detail"]])

    by_tool = {}
    by_skill = {}
    by_plugin = {}
    for e in ev:
        if e["kind"] == "tool":
            by_tool[e["detail"]] = by_tool.get(e["detail"], 0) + 1
        elif e["kind"] == "skill":
            by_skill[e["detail"]] = by_skill.get(e["detail"], 0) + 1
            if ":" in e["detail"]:
                p = e["detail"].split(":", 1)[0]
                by_plugin[p] = by_plugin.get(p, 0) + 1

    L = [f"# Session: `{sid}`", f"transcript: `{path}`", "",
         "| Metric | Value |", "|---|---|"]
    for k in ("total_tokens", "turns", "tool_calls", "edits", "duration_min"):
        L.append(f"| {k} | {res.get(k, '')} |")
    if by_tool:
        L += ["", "## Tools", *[f"- {t}: {n}" for t, n in sorted(by_tool.items(), key=lambda x: -x[1])]]
    if by_skill:
        L += ["", "## Skills", *[f"- {t}: {n}" for t, n in sorted(by_skill.items(), key=lambda x: -x[1])]]
    if by_plugin:
        L += ["", "## Plugins", *[f"- {t}: {n}" for t, n in sorted(by_plugin.items(), key=lambda x: -x[1])]]
    if subagents:
        L += ["", "## Subagents", "",
              "| Agent | Description | Tokens | Tool calls | Duration, min |", "|---|---|---|---|---|"]
        for s in subagents:
            L.append(f"| {s['agent']} | {s['description'] or ''} | {s.get('total_tokens', 0)} | "
                     f"{s.get('tool_calls', 0)} | {s.get('duration_min', '')} |")
    open(f"{a.out}.md", "w").write("\n".join(L) + "\n")
    print("\n".join(L))
    print(f"\nfiles: {a.out}.md, {a.out}.timeline.csv")


if __name__ == "__main__":
    main()
