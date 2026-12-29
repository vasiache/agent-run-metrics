# Receive contract for agent-run-metrics pushes

What a receiving endpoint must accept so the plugin can deliver to it, and
what a component in front of the receiver must do in a multi-tenant
environment. Written against plugin version 0.3.x.

## What the plugin sends

| Property | Value |
|---|---|
| Method | `POST` |
| URL | `<endpoint>/metrics/job/<job>/instance/<instance>[/<label>/<value>...]` — the endpoint is used verbatim, one path segment pair per label; `job`, `instance` and label names/values are URL-encoded |
| Headers | `Content-Type: text/plain`; `Authorization: Bearer <token>` only when a token is configured |
| Body | Prometheus text exposition format: one `# TYPE` line per family, then sample lines `metric_name{labels} value` |
| Success | any 2xx status (`response.ok`); anything else — including a network error or a timeout — counts as a failed push |
| Timeout | 5 seconds per request, client-side (`AbortSignal.timeout`) |
| Retries | none on the request level; OpenCode retries a failed final push exactly once; Claude Code re-reads the whole transcript on the next event, so cumulative totals self-heal |
| Body size | capped client-side at 1000 series / 1 MB (deterministic truncation, summary gauges preserved) |
| Frequency | at most one push per 15 s per session (Claude Code `PostToolUse` only; `Stop`/`SessionEnd` are unthrottled), at most 60 push starts per minute per process (OpenCode), plus an escalating pause after consecutive failures |

The response body is ignored. There is no handshake: the first push is a
plain `POST`, and a receiver that answers 2xx to it is compatible.

## What the receiving side must provide

A plain Prometheus push receiver works as-is. Anything that ingests the
Prometheus text exposition format on a plain `POST` — vmagent
(`/api/v1/import/prometheus`), VictoriaMetrics single-node, or a proxy in
front of them — fits without changes when the plugin's endpoint points at
it.

### Single-tenant environment

Point `AGENT_METRICS_ENDPOINTS` at the receiver's import URL. If the
receiver has no label-in-path support, put a tiny rewrite in front: strip
the `/metrics/job/.../instance/...` suffix (it is grouping metadata; the
same `job`, `instance` and extra labels can be attached by the proxy as
query parameters or headers, depending on the receiver's API) and forward
the body unchanged. Alternatively configure `job`, `instance` and
`AGENT_METRICS_LABELS` and let the proxy drop the path suffix — the body
itself never depends on the URL shape.

### Multi-tenant environment

The tenant is not a series label. In the hosted deployment the component in
front of the receiver:

1. validates the client's JWT (issuer, audience, remote JWKS);
2. resolves the tenant from a claim inside the validated token (never from
   a client-supplied header or the URL);
3. sets the tenant header (`X-Tenant-Id`) itself, overwriting anything the
   client sent;
4. routes the request to the tenant's own storage path based on that header
   and fails closed when it is absent.

An environment with a model gateway (for example LiteLLM) that has no JWT
can substitute steps 1–2 with its own client identity — an API key check
and a key-to-tenant mapping serve the same purpose. The plugin does not
care which mechanism runs in front: it presents whatever token is
configured (`AGENT_METRICS_TOKEN`, `AGENT_METRICS_TOKEN_FILE`, or a grant
store refreshed by `AGENT_METRICS_TOKEN_REFRESH_COMMAND`) and uses the
endpoint verbatim.

## Limits observed on the hosted receive path

- request body: 8 MB at the ingress;
- frequency: no per-client rate limit is configured on the receive path
  today — clients are expected to self-limit, which the plugin now does
  (15 s per session, 60 starts per minute per process, escalating
  failure pause);
- availability: the plugin treats the receiver as best-effort telemetry —
  a down receiver never blocks the agent.
