import test from "node:test";
import assert from "node:assert/strict";

import { buildMetricsPushUrl, createMetricsPushClient } from "../integrations/common/metrics-endpoint.mjs";

const endpoint = "https://gateway.example/push";
const config = {
  enabled: true,
  endpoint,
  job: "job a/b",
  runtime: "opencode",
  instance: "host a/b",
  labels: {},
  token: null,
  tokenFile: null,
  debug: true,
};

function jwt(payload) {
  return `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;
}

test("metrics endpoint URL encodes job instance and labels", () => {
  const url = buildMetricsPushUrl({
    endpoint,
    job: "job a/b",
    instance: "host a/b",
    labels: { user: "a b/x", project: "demo" },
  });
  assert.equal(
    url,
    "https://gateway.example/push/metrics/job/job%20a%2Fb/instance/host%20a%2Fb/user/a%20b%2Fx/project/demo",
  );
});

test("metrics endpoint URL uses the endpoint verbatim", () => {
  const url = buildMetricsPushUrl({
    endpoint: "https://gateway.example/push/tenant-a",
    job: "job",
    instance: "host",
    labels: {},
  });
  assert.equal(url, "https://gateway.example/push/tenant-a/metrics/job/job/instance/host");
});

test("metrics endpoint URL does not substitute tenant placeholders and ignores tokens", () => {
  const url = buildMetricsPushUrl({
    endpoint: "https://gateway.example/push/<tenant>",
    job: "job",
    instance: "host",
    labels: {},
    token: jwt({ tenant_id: "tenant-a" }),
  });
  assert.equal(url, "https://gateway.example/push/<tenant>/metrics/job/job/instance/host");
});

test("metrics endpoint delivery sends body and bearer token", async () => {
  const calls = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => "raw-token",
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200 };
    },
    logger: () => {},
  });

  assert.equal(await client.push({ labels: { session: "full-session" }, body: "metric 1\n" }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, "Bearer raw-token");
  assert.equal(calls[0].options.headers["Content-Type"], "text/plain");
  assert.equal(calls[0].options.body, "metric 1\n");
});

test("metrics endpoint delivery rereads rotated credentials", async () => {
  const tokens = ["first", "second"];
  const authorization = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => tokens.shift(),
    fetchImpl: async (_url, options) => {
      authorization.push(options.headers.Authorization);
      return { ok: true, status: 200 };
    },
    logger: () => {},
  });
  await client.push({ labels: {}, body: "first\n" });
  await client.push({ labels: {}, body: "second\n" });
  assert.deepEqual(authorization, ["Bearer first", "Bearer second"]);
});

test("metrics endpoint delivery returns false for HTTP and network failures", async () => {
  for (const fetchImpl of [
    async () => ({ ok: false, status: 401 }),
    async () => { throw new Error("offline"); },
  ]) {
    const client = createMetricsPushClient({
      config,
      tokenProvider: async () => null,
      fetchImpl,
      logger: () => {},
    });
    assert.equal(await client.push({ labels: {}, body: "metric\n" }), false);
  }
});

test("metrics endpoint delivery aborts slow requests", async () => {
  let observedSignal;
  // AbortSignal.timeout arms an unref'd timer; keep the loop alive while the
  // push is pending or the test runner drains first and cancels the file
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const client = createMetricsPushClient({
      config,
      tokenProvider: async () => null,
      timeoutMs: 5,
      fetchImpl: async (_url, { signal }) => {
        observedSignal = signal;
        return new Promise((_resolve, reject) => {
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      },
      logger: () => {},
    });
    assert.equal(await client.push({ labels: {}, body: "metric\n" }), false);
    assert.equal(observedSignal.aborted, true);
  } finally {
    clearInterval(keepAlive);
  }
});

test("metrics endpoint disabled config performs no token or network I/O", async () => {
  let reads = 0;
  let requests = 0;
  const client = createMetricsPushClient({
    config: { ...config, enabled: false, endpoint: null },
    tokenProvider: async () => { reads++; return "secret"; },
    fetchImpl: async () => { requests++; return { ok: true, status: 200 }; },
    logger: () => {},
  });
  assert.equal(await client.push({ labels: {}, body: "metric\n" }), false);
  assert.equal(reads, 0);
  assert.equal(requests, 0);
});

test("metrics endpoint debug logs never expose credentials", async () => {
  const messages = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => { throw new Error("super-secret-token"); },
    fetchImpl: async () => ({ ok: true, status: 200 }),
    logger: (message) => messages.push(message),
  });
  assert.equal(await client.push({ labels: {}, body: "metric\n" }), false);
  assert.equal(messages.join("\n").includes("super-secret-token"), false);
});

function syntheticBody(seriesCount, { withGauges = true } = {}) {
  const lines = ["# TYPE agent_tool_calls_total counter"];
  for (let i = 0; i < seriesCount; i++) {
    lines.push(`agent_tool_calls_total{runtime="opencode",session="s",tool="tool-${String(i).padStart(5, "0")}"} 1`);
  }
  if (withGauges) {
    lines.push("# TYPE agent_context_max_tokens gauge", 'agent_context_max_tokens{runtime="opencode",session="s"} 4242');
    lines.push("# TYPE agent_run_duration_seconds gauge", 'agent_run_duration_seconds{runtime="opencode",session="s"} 99');
  }
  return lines.join("\n") + "\n";
}

test("metrics endpoint keeps a body within the limits verbatim", async () => {
  const messages = [];
  const calls = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => null,
    fetchImpl: async (_url, options) => { calls.push(options); return { ok: true, status: 200 }; },
    logger: (message) => messages.push(message),
  });
  const body = syntheticBody(50);
  await client.push({ labels: {}, body });
  assert.equal(calls[0].body, body); // byte-identical
  assert.equal(messages.join("\n").includes("truncat"), false);
});

test("metrics endpoint truncates an oversized series count deterministically", async () => {
  const messages = [];
  const calls = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => null,
    fetchImpl: async (_url, options) => { calls.push(options); return { ok: true, status: 200 }; },
    logger: (message) => messages.push(message),
  });
  const body = syntheticBody(1500);
  await client.push({ labels: {}, body });
  const sent = calls[0].body;
  const series = sent.split("\n").filter((l) => l && !l.startsWith("#")).length;
  assert.ok(series <= 1000, `sent ${series} series, expected the client cap`);
  // the singleton gauges survive truncation: the dashboard reads them
  assert.match(sent, /agent_context_max_tokens\{[^}]*\} 4242/);
  assert.match(sent, /agent_run_duration_seconds\{[^}]*\} 99/);
  // truncation is deterministic: the same body truncates to the same bytes
  const calls2 = [];
  const client2 = createMetricsPushClient({
    config,
    tokenProvider: async () => null,
    fetchImpl: async (_url, options) => { calls2.push(options); return { ok: true, status: 200 }; },
    logger: () => {},
  });
  await client2.push({ labels: {}, body });
  assert.equal(calls2[0].body, sent);
  assert.match(messages.join("\n"), /body truncated: kept \d+ of 1502 series/);
});

test("metrics endpoint truncates a body above the byte limit", async () => {
  const calls = [];
  const client = createMetricsPushClient({
    config,
    tokenProvider: async () => null,
    fetchImpl: async (_url, options) => { calls.push(options); return { ok: true, status: 200 }; },
    logger: () => {},
  });
  const fat = "x".repeat(120);
  const lines = ["# TYPE agent_tokens_total counter"];
  for (let i = 0; i < 20000; i++) {
    lines.push(`agent_tokens_total{runtime="opencode",session="s",kind="k-${String(i).padStart(6, "0")}"} ${fat}`);
  }
  lines.push("# TYPE agent_context_max_tokens gauge", 'agent_context_max_tokens{runtime="opencode",session="s"} 7');
  const body = lines.join("\n") + "\n";
  assert.ok(body.length > 1_000_000);
  await client.push({ labels: {}, body });
  const sent = calls[0].body;
  assert.ok(sent.length <= 1_001_000, `sent ${sent.length} bytes, expected the byte cap to hold`);
  assert.match(sent, /agent_context_max_tokens\{[^}]*\} 7/); // gauge survives
});
