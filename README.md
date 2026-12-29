# agent-run-metrics

Counters for AI coding agents: how many tokens a session burned, which tools
it ran, how long it took. The data lands in your own monitoring
(vmagent, VictoriaMetrics, Grafana) and stays on your infrastructure.

Supported agents: OpenCode (V1 plugin API, 1.18.x and 1.19.x distributions) and
Claude Code. Others are not started yet; see
[docs/adapter-template.md](docs/adapter-template.md) for the adapter
contract.

## Repository layout

```text
├── integrations/            one folder per agent
│   ├── common/              host-neutral core: config, token, metrics push,
│   │                        rendering, session aggregation, throttled
│   │                        delivery, diff counting, report helper
│   ├── opencode/            plugin.js (V1 adapter, live counters) + run_timeline.py
│   └── claude-code/         install.mjs + push-metrics.mjs + session_timeline.py
├── contract-tests/          adapter contract suites (event / snapshot styles)
├── docs/                    adapter contract and checklist
├── scripts/                 build, pack and artifact check
├── dist/                    built, self-contained artifacts (npm run build);
│                            npm run pack assembles the installable dist/plugin/
├── tests/                   unit + artifact tests
├── dashboards/              Grafana dashboard
├── alerts/vmalert.yml       anomaly rules (token burst, slow feedback)
└── deploy/                  local monitoring stack in docker compose
```

## Quick start

1. Start the monitoring stack:

```bash
cd deploy && docker compose up -d
```

Grafana opens at http://localhost:3000. The "Agent run cost" dashboard is
already loaded against the provisioned VictoriaMetrics datasource. Metrics are
received on port 9091.

2. Connect your agent (next two sections).

## Plugin distribution

`npm run pack` assembles the installable layout under `dist/plugin/`. The
public plugin catalog ships this directory as-is; nothing on the client
machine rebuilds it, and sources with relative imports never enter it — only
the self-contained bundles from `dist/` do. The run is deterministic: two
packs on the same tree produce byte-identical files. `SOURCE_COMMIT=<sha>`
stamps a `sourceCommit` field into the manifest.

```text
dist/plugin/
├── .claude-plugin/plugin.json    Agent Plugins manifest (copy of plugin.json)
├── LICENSE, README.md, alerts/, dashboards/, docs/
├── claude-code/                  hooks.json + built push-metrics.mjs + install.mjs
├── opencode/                     built plugin.js
└── package.json                  minimal OpenCode package entry point
```

The layout is stale-check gated: if `dist/` is out of date relative to
`integrations/`, packing fails via the regular `check:artifacts` run.

## OpenCode

Copy the self-contained plugin into the project, or into
`~/.config/opencode/plugin/` to cover all projects. For the full plugin
directory layout (hooks, dashboards, docs alongside the bundles) use the
packaged distribution instead — see
[Plugin distribution](#plugin-distribution):

```bash
npm run build   # or use the checked-in dist/opencode/v1/plugin.js
mkdir -p <project>/.opencode/plugin
cp dist/opencode/v1/plugin.js <project>/.opencode/plugin/metrics.js
export AGENT_METRICS_ENDPOINTS=http://localhost:9091/api/v1/import/prometheus
```

OpenCode V1 also accepts per-plugin options (the `"plugin": [[name, options]]`
tuple in `opencode.json`); explicit options win over environment variables:

```jsonc
{ "plugin": [["./metrics.js", { "endpoint": "http://localhost:9091/api/v1/import/prometheus", "labels": { "user": "alice" } }]] }
```

### Install via npm

The repository is an npm-installable OpenCode plugin: the package entry point
is the built artifact, so npm can install and load it without any local file
copying.

The package is not on the registry yet. `package.json` is marked `private`,
which makes `npm publish` refuse to run, so the command below fails until the
first release is cut.

```bash
npm install agent-run-metrics
```

```jsonc
{ "plugin": [["agent-run-metrics", { "endpoint": "http://localhost:9091/api/v1/import/prometheus" }]] }
```

### Config file

npm-installed plugins receive no options, so the OpenCode integration also
reads a JSON settings file from the host's configuration root. The first
existing file wins:

1. `$OPENCODE_CONFIG_DIR/agent-metrics.json`
2. `~/.config/opencode/agent-metrics.json`
3. `~/.opencode/agent-metrics.json`

```json
{
  "endpoint": "http://localhost:9091/api/v1/import/prometheus",
  "tokenFile": "~/gateway.token",
  "labels": { "user": "alice" }
}
```

The file understands the same fields as the options table below. Precedence
per field: plugin options, then `AGENT_METRICS_*` environment variables, then
this file, then defaults. Labels are the exception: they merge per key across
the config file,
`AGENT_METRICS_LABELS` and plugin options, options winning a key conflict.
A malformed file disables delivery with a single configuration error.

Report for a finished session:

```bash
python3 integrations/opencode/run_timeline.py --list
python3 integrations/opencode/run_timeline.py --session <id> \
    --metrics-endpoint http://localhost:9091/api/v1/import/prometheus --label user=alice
```

The report reads the local OpenCode database read-only and writes `run.md`
plus `run.timeline.csv`. It can also answer "how much time passed between the
code edit and the test result" (`--gate-regex`, `--watch`).

## Claude Code

One command: it copies the built hook artifact, adds the hooks and the
metrics env to `~/.claude/settings.json` (idempotent, existing hooks are
preserved), checks the metrics endpoint and runs a self-test:

```bash
npm run build   # refresh dist/claude-code/push-metrics.mjs first
node integrations/claude-code/install.mjs
# or: node integrations/claude-code/install.mjs --metrics-endpoint http://localhost:9091/api/v1/import/prometheus
# undo: node integrations/claude-code/install.mjs --uninstall
```

Manual install (fallback): copy
[dist/claude-code/push-metrics.mjs](dist/claude-code/push-metrics.mjs)
to `~/.claude/hooks/agent-metrics/` and merge
[settings.example.json](integrations/claude-code/settings.example.json) into
`~/.claude/settings.json`. Restart Claude Code (or open `/hooks`) afterwards.

Report for a finished session:

```bash
python3 integrations/claude-code/session_timeline.py --list
python3 integrations/claude-code/session_timeline.py --session <id> \
    --metrics-endpoint http://localhost:9091/api/v1/import/prometheus --label user=alice
```

## Configuration (live counters)

Explicit plugin options win over environment variables.

| Option / Variable | Default | Meaning |
|---|---|---|
| `endpoint` / `AGENT_METRICS_ENDPOINTS` | required | Push URL, used verbatim, e.g. `https://metrics.example.com/push` (the hosted gateway form — no tenant id in the address; the gateway resolves the tenant from the user's JWT on each push). Without it the integration stays idle and performs no I/O |
| `job` / `AGENT_METRICS_JOB` | `opencode` / `claude-code` | job label |
| `runtime` / `AGENT_METRICS_RUNTIME` | runtime default | runtime label on every series |
| `instance` / `AGENT_METRICS_INSTANCE` | hostname | instance label |
| `labels` / `AGENT_METRICS_LABELS` | none | extra labels, `k=v,k2=v2`; merged per key across the config file, `AGENT_METRICS_LABELS` and plugin options, options winning a key conflict; the names `runtime`, `session`, `project`, `instance`, `job`, `kind`, `tool`, `skill`, `plugin`, `agent`, `decision`, `parent_session` are reserved |
| `token` / `AGENT_METRICS_TOKEN` | none | bearer token |
| `tokenFile` / `AGENT_METRICS_TOKEN_FILE` | none | raw token file, trimmed, reread per push (rotation applies on the next delivery); a missing, empty, or unreadable explicitly configured file fails that push |
| `tokenStore` / `AGENT_METRICS_TOKEN_STORE` | none | grant store: a JSON file with `access_token` and `expires_at` (epoch seconds), written by the platform's login flow. Used only when no explicit token or token file is configured, reread per push; a stale grant refreshes silently by running `tokenRefreshCommand`. A missing or malformed grant means no credential: the push is skipped silently (see `debug`) |
| `tokenRefreshCommand` / `AGENT_METRICS_TOKEN_REFRESH_COMMAND` | none | command line that refreshes the grant store, resolved from `PATH` (for example `acme auth token`); split on spaces into program and arguments. Must be configured together with `tokenStore` — configuring only one is a configuration error that disables delivery |
| `debug` / `AGENT_METRICS_DEBUG` | off | concise failure logging to stderr; never logs credentials |

The `user` label defaults to the OS username in Claude Code; OpenCode sets no
default, so pass it via labels (for example `labels.user` in the config file).
Previous implicit
deployment-specific identity and grant-discovery fallbacks (vendor
telemetry and token files) were removed from the generic integrations;
configure them via labels or a token file instead. The only remaining
automatic credential source is the deployment's own grant store: point
`AGENT_METRICS_TOKEN_STORE` at the JSON file the login flow writes and set
`AGENT_METRICS_TOKEN_REFRESH_COMMAND` to the command that refreshes it; the
integrations read the store when no explicit token is configured and refresh
it silently when it expires.

## Metrics reference

Both runtimes emit the same families; `runtime` (`opencode` / `claude-code`)
tells them apart. Live: `agent_tokens_total{runtime,kind}`,
`agent_tool_calls_total{runtime,tool}`, `agent_skill_calls_total{runtime,skill}`,
`agent_plugin_calls_total{runtime,plugin}`, `agent_context_max_tokens{runtime}`,
`agent_run_duration_seconds{runtime}`. Skills are counted by name: OpenCode
takes the name from the arguments of its `skill` tool call, Claude Code from
Skill tool calls in the transcript (`plugin:skill` names feed the plugin
family, which stays Claude Code only); every plugin is counted, including the
metrics integration itself.

Edit and permission families appear when the host provides the data:
`agent_file_edits_total{runtime,kind}` counts approximate added
and deleted lines (OpenCode: unified diff from edit tool metadata; Claude Code:
LCS delta of `old_string`/`new_string` from the transcript); `agent_permission_decisions_total{runtime,decision}`
counts permission outcomes (`allow` / `deny`) — a permission decision is not
"accepted code" (OpenCode only: Claude Code hooks expose no deny signal, so it
emits no permission family); `agent_tool_duration_seconds_total{runtime,tool}`
sums wall-clock tool execution time (OpenCode pairs `tool.execute.before`/`after`
by call id; Claude Code pairs transcript `tool_use`/`tool_result` timestamps).

`agent_context_max_tokens` is the maximum observed prompt usage per session
(`input + cache_read + cache_write`), not the model's context-window
capacity. OpenCode derives it from usage deltas; Claude Code from transcript
snapshots.

Subagent runs are counted separately, per agent type (`Explore`, `Plan`,
`general`, ...): `agent_subagent_tokens_total{agent,kind}` and
`agent_skill_calls_total{runtime,skill}` are emitted by both runtimes.
Claude Code adds `agent_subagent_spawns_total{agent}`,
`agent_subagent_tool_calls_total{agent,tool}`,
`agent_subagent_context_max_tokens{agent}` and
`agent_subagent_duration_seconds{agent}`; it reads the runs from
`<session>/subagents/` transcript files next to the main transcript, and runs
of the same agent type merge into one series. OpenCode runs a subagent in its
own session, so the host tells the plugin which session owns it and which
agent it is (`session.created` / `session.updated`, then one host lookup for
a session created before the plugin started). The main-session series do not
include subagent work, so a session's full spend is main + subagent series.

Every series carries `parent_session`: the session that owns the work. For a
main session it is the session itself; for a subagent series it is the
session that spawned it. `sum by (parent_session)` therefore collects the work
of a session together with its subagents.

Parallel sessions are separated, not merged: every live series carries
`session` (the full session id) and `project`, so two concurrent runs on one
host get their own grouping keys instead of overwriting each other. OpenCode
takes `project` from the basename of the working directory; Claude Code takes
it from the slug in the transcript path and omits the label when the slug
cannot be decoded. Delivery is serialized per session: one active request,
one trailing request with the newest totals, a 15-second throttle, and an
idle flush that never stacks a second concurrent request. On top of the
per-session throttle a process-wide guard bounds the request rate no matter
how many sessions or trailing requests queue up: a sliding minute caps push
starts at 60 per process, and a series of consecutive failed pushes opens an
escalating pause (1 s doubling up to 60 s, reset by any success). Skipped
pushes are deferred, not dropped — the next event, idle flush, or dispose
retries them. The final push on dispose is retried exactly once after a
one-second pause. Every push body is capped client-side at 1000 series /
1 MB: an extreme session (thousands of distinct tool or skill names) is
truncated deterministically — summary gauges always survive, sample series
keep their order until the budget runs out, and a `debug` line reports the
cut. In Claude Code the per-session throttle runs through a stamp file in
the system temp directory that is claimed atomically, so any number of
concurrent hook processes on one session yield exactly one delivery per
window. Claude Code
subagent series carry the parent session's `session` label; OpenCode subagent
series keep their own session id and name the owner in `parent_session`.
Session groups expire from the dashboard's "Active sessions" panel 5 minutes
after their last push. Alerts aggregate over sessions
(`sum by (instance, user)`).

Per-session summary (both report scripts): `agent_session_tokens_total`,
`agent_session_turns`, `agent_session_edits_total`,
`agent_session_tool_calls_total`, `agent_session_duration_seconds`, all with a
`runtime` label. `agent_session_cost_total` comes from OpenCode only (its DB
tracks cost); Claude Code transcripts carry no pricing, so cost needs a pricing
table first. The OpenCode analyzer emits `agent_edit_to_gate_seconds{gate}`
when you pass `--gate-regex` and `--watch`.

## Migrating from a version without `parent_session`

Series labels are part of the push path: a push goes to
`/metrics/job/<job>/instance/<instance>/<label>/<value>/...`, one path
segment per label pair. Adding the `parent_session` label therefore changes
the group key. A group created by the older version is not updated anymore;
it keeps its last values in the storage (VictoriaMetrics) as frozen series.

To migrate:

1. List the old groups. Their paths have the shape
   `/metrics/job/<job>/instance/<instance>/<label>/<value>/...` without the
   `parent_session` segment.
2. Delete every such group with
   `DELETE /metrics/job/<job>/instance/<instance>/<label>/<value>/...`,
   using the same path that was pushed.
3. Repeat for each job and instance that ran before the upgrade.

Until the old groups are deleted, the old and the new series exist side by
side, so the totals are inflated by the leftover values.

## Compatibility

- OpenCode V1 plugin API (`MetricsPlugin(input, options)`) — supported:
  1.18.x and 1.19.x distributions. The next-generation OpenCode plugin API
  is not supported yet, because its current dev documentation does not expose
  the usage snapshots and completed-tool events this project needs.
- DeepSeekCode, KiloCode, QwenCode — not started; the adapter contract and
  contract suites are in [docs/adapter-template.md](docs/adapter-template.md).
- Receiving the pushes: what an endpoint must accept, and what a
  multi-tenant front component must enforce, is in
  [docs/receive-contract.md](docs/receive-contract.md).
- Artifacts are built with esbuild (`npm run build`); `npm run
  check:artifacts` verifies regeneration produces no diff.

## License

Apache-2.0
