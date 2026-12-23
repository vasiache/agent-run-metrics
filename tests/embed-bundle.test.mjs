import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const embedPath = new URL("../dist/opencode/v1/core.embed.js", import.meta.url);

// --- fixtures: the real corporate deployment shape ---

// header: a plain script (no exports) that publishes the deployment settings
// on globalThis for the embedded core to pick up
const headerFixture = `// deployment header
globalThis.__agentRunMetricsDeployment = {
  endpoint: "https://gateway.example/push",
  tokenFile: "~/gateway.token",
};
`;

// footer: a wrapper with its own distinct name, exported under the core's
// MetricsPlugin alias. The core already declares the MetricsPlugin binding,
// so a footer declaring its own `function MetricsPlugin` is a redeclaration
// SyntaxError — the wrapper name is load-bearing.
const footerFixture = `// deployment footer
function DeploymentMetricsPlugin(input, options = {}) {
  const deployment = globalThis.__agentRunMetricsDeployment;
  return globalThis.__agentRunMetricsCore.MetricsPlugin(input, {
    endpoint: deployment.endpoint,
    tokenFile: deployment.tokenFile,
    ...options,
    labels: { user: "deployment-user" },
  });
}
export { DeploymentMetricsPlugin as MetricsPlugin };
`;

async function writeBundle(header) {
  assert.ok(existsSync(embedPath), "embed bundle is missing; run npm run build");
  const root = await mkdtemp(path.join(tmpdir(), "arm-bundle-"));
  const bundle = path.join(root, "bundle.mjs");
  await writeFile(bundle, header + readFileSync(embedPath, "utf8") + footerFixture);
  return { root, url: pathToFileURL(bundle).href };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

// the token file is real I/O: poll on a real timer instead of a fixed sleep
async function waitForPushes(calls, count, deadlineMs = 5000) {
  const deadline = Date.now() + deadlineMs;
  while (calls.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// isolate the token-file lookup: point ~ at a temp home and strip any
// AGENT_METRICS_* overrides from the environment
function stashDeploymentEnv(home) {
  const saved = {};
  for (const key of ["HOME", ...Object.keys(process.env)]) {
    if (key === "HOME" || key.startsWith("AGENT_METRICS_")) {
      saved[key] = process.env[key];
    }
  }
  process.env.HOME = home;
  for (const key of Object.keys(saved)) {
    if (key !== "HOME" && saved[key] !== undefined) delete process.env[key];
  }
  return saved;
}

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("deployment bundle exports exactly the MetricsPlugin function", async () => {
  const { root, url } = await writeBundle(headerFixture);
  try {
    const module = await import(url);
    assert.deepEqual(Object.keys(module), ["MetricsPlugin"]);
    assert.equal(typeof module.MetricsPlugin, "function");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deployment bundle pushes to the endpoint configured in the header", async () => {
  const { root, url } = await writeBundle(headerFixture);
  const home = await mkdtemp(path.join(tmpdir(), "arm-home-"));
  // surrounding whitespace proves the file content is trimmed before the push
  await writeFile(path.join(home, "gateway.token"), "  \n  bundle-file-token  \n\n");
  const module = await import(url);

  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200 };
  };
  const savedEnv = stashDeploymentEnv(home);
  try {
    const plugin = await module.MetricsPlugin(
      { project: { id: "proj-1" }, directory: "/work/demo" },
      {},
    );
    await plugin.event({
      event: {
        type: "message.updated",
        properties: { info: { role: "assistant", id: "m1", sessionID: "ses_A-full", tokens: { input: 100 } } },
      },
    });
    await plugin.event({ event: { type: "session.idle", properties: { sessionID: "ses_A-full" } } });
    await waitForPushes(calls, 1);
    await settle();
    assert.equal(calls.length, 1);
    assert.ok(
      calls[0].url.startsWith("https://gateway.example/push/metrics/job/"),
      `push URL should start with the header endpoint, got ${calls[0].url}`,
    );
    assert.equal(
      calls[0].options.headers.Authorization,
      "Bearer bundle-file-token",
      "push must carry the token read from the header's tokenFile",
    );
    assert.match(
      calls[0].options.body,
      /user="deployment-user"/,
      "push body must carry the footer's deployment label",
    );
    await plugin.dispose();
  } finally {
    restoreEnv(savedEnv);
    globalThis.fetch = original;
    await settle();
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});
