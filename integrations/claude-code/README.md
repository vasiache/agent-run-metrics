# Claude Code integration

Two parts:

1. `push-metrics.mjs` sends counters to the metrics endpoint while you work.
2. `session_timeline.py` builds a report for a finished session.

How part 1 works: Claude Code saves every session to a transcript file and
calls the script through [hooks](https://code.claude.com/docs/en/hooks) at the
right moments. The script re-reads the transcript and pushes cumulative totals.
It holds no state, so a crash or a missed push never corrupts the numbers.

## Install

```bash
node install.mjs
# or: node install.mjs --metrics-endpoint https://metrics.example.com/push
# undo: node install.mjs --uninstall
```

The installer copies the hook script to `~/.claude/hooks/agent-metrics/`,
merges the hooks and `AGENT_METRICS_ENDPOINTS` into `~/.claude/settings.json`
(idempotent, existing hooks are preserved), checks the metrics endpoint and runs a
self-test on the most recent transcript. Restart Claude Code (or open
`/hooks`) afterwards.

Manual install (fallback): copy `push-metrics.mjs` to
`~/.claude/hooks/agent-metrics/` and merge
[settings.example.json](settings.example.json) into `~/.claude/settings.json`.

## Script settings (env)

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_METRICS_ENDPOINTS` | required | Push URL, e.g. `https://metrics.example.com/push`. No tenant id in the address: the gateway resolves the tenant from the user's JWT on each push |
| `AGENT_METRICS_JOB` | `claude-code` | job label |
| `AGENT_METRICS_RUNTIME` | `claude-code` | runtime label on every series |
| `AGENT_METRICS_INSTANCE` | hostname | instance label |
| `AGENT_METRICS_LABELS` | none | extra labels, `k=v,k2=v2` |
| `AGENT_METRICS_TOKEN` | none | bearer token, sent as `Authorization: Bearer <token>` |
| `AGENT_METRICS_TOKEN_FILE` | none | path to a file with the raw token; the file is reread on every push |
| `AGENT_METRICS_TOKEN_STORE` | none | grant store: a JSON file with `access_token` and `expires_at` (epoch seconds), written by the platform's login flow; used when no explicit token is configured, reread on every push; stale grants refresh silently by running the refresh command |
| `AGENT_METRICS_TOKEN_REFRESH_COMMAND` | none | command line that refreshes the grant store, resolved from `PATH` (for example `acme auth token`); must be configured together with `AGENT_METRICS_TOKEN_STORE` — only one of the two is a configuration error that disables delivery |
| `AGENT_METRICS_DEBUG` | none | print push errors to stderr |

Authentication: configure `AGENT_METRICS_TOKEN_STORE` and
`AGENT_METRICS_TOKEN_REFRESH_COMMAND` once after the platform login; the
grant token is picked up automatically on the next push — no
`AGENT_METRICS_TOKEN` setup needed. Explicit `AGENT_METRICS_TOKEN` or
`AGENT_METRICS_TOKEN_FILE` still wins over the grant store. Without any
credential, pushes are skipped silently (set `AGENT_METRICS_DEBUG=1` to see
why).

Identity and scope labels are filled automatically:

- `user`: the OS username; `AGENT_METRICS_LABELS=user=...` overrides.
- `session`: the full session id, so parallel sessions on one host push under
  separate grouping keys instead of overwriting each other. Never truncated.
- `project`: the project name decoded from the transcript path
  (`.../-home-me-projects-myrepo/...` becomes `myrepo`).

| Hook | What happens |
|---|---|
| `PostToolUse` | push, at most once per 15 seconds per session |
| `Stop` | push at the end of every assistant turn (main data path) |
| `SessionEnd` | final push |

## What is counted

Tokens by kind (`input`, `output`, `reasoning`, `cache_read`, `cache_write`),
tool calls by tool name, skill calls (the `Skill` tool) and plugin calls (the
`plugin:skill` prefix; every plugin is counted, including this integration),
the largest prompt size seen in the session (`input + cache_read +
cache_write`, not the model context window), session duration. A retried
assistant message is counted once, not twice.

Subagent runs are counted under their own families, labeled with the agent
type from the run's `meta.json` (`agent_subagent_spawns_total`,
`agent_subagent_tokens_total`, `agent_subagent_tool_calls_total`,
`agent_subagent_context_max_tokens`, `agent_subagent_duration_seconds`).
The hook picks them up from `<session-id>/subagents/agent-*.jsonl` next to
the main transcript; runs of the same agent type merge into one series, and
the parent-session counters do not include them.

## Offline check

```bash
node push-metrics.mjs --self-test fixtures/sample-transcript.jsonl
```

Prints what would be sent, without any network access.

## Report for a finished session

```bash
python3 session_timeline.py --list
python3 session_timeline.py --session <id> \
    --metrics-endpoint http://localhost:9091/api/v1/import/prometheus --label user=alice
```

Writes `run.md` and `run.timeline.csv` into the current working directory (the
`--out` option changes the file prefix) and sends the session summary
(tokens, turns, tool calls, edits, duration) to the metrics endpoint. Access token
comes from `--token` or `AGENT_METRICS_TOKEN`.
Skills, plugins and subagent runs (name, description, tokens, tool calls,
duration) are listed in the report.
