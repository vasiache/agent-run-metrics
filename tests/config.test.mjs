import test from "node:test";
import assert from "node:assert/strict";

import { MetricsConfigurationError, resolveMetricsConfig } from "../integrations/common/config.mjs";

test("configuration prefers explicit options over environment", () => {
  const config = resolveMetricsConfig({
    options: {
      endpoint: "https://options.example/push",
      job: "options-job",
      runtime: "options-runtime",
      instance: "options-instance",
      labels: { user: "options-user" },
      token: "options-token",
      tokenFile: "/options/token",
      debug: true,
    },
    env: {
      AGENT_METRICS_ENDPOINTS: "https://env.example/push",
      AGENT_METRICS_JOB: "env-job",
      AGENT_METRICS_RUNTIME: "env-runtime",
      AGENT_METRICS_INSTANCE: "env-instance",
      AGENT_METRICS_LABELS: "user=env-user,profile=test",
      AGENT_METRICS_TOKEN: "env-token",
      AGENT_METRICS_TOKEN_FILE: "/env/token",
      AGENT_METRICS_DEBUG: "0",
    },
    runtime: "adapter-runtime",
    defaults: { instance: "adapter-instance" },
  });

  assert.deepEqual(config, {
    enabled: true,
    endpoint: "https://options.example/push",
    job: "options-job",
    runtime: "options-runtime",
    instance: "options-instance",
    labels: { user: "options-user", profile: "test" },
    token: "options-token",
    tokenFile: "/options/token",
    tokenStore: null,
    tokenRefreshCommand: null,
    debug: true,
  });
});

test("configuration maps environment and adapter defaults", () => {
  const config = resolveMetricsConfig({
    env: {
      AGENT_METRICS_ENDPOINTS: "https://env.example/push",
      AGENT_METRICS_LABELS: "user=env-user, profile=test",
      AGENT_METRICS_DEBUG: "1",
    },
    runtime: "opencode",
    defaults: { instance: "host-a" },
  });

  assert.equal(config.job, "opencode");
  assert.equal(config.runtime, "opencode");
  assert.equal(config.instance, "host-a");
  assert.deepEqual(config.labels, { user: "env-user", profile: "test" });
  assert.equal(config.debug, true);
});

test("configuration disables delivery without endpoint", () => {
  const config = resolveMetricsConfig({ env: {}, runtime: "opencode" });
  assert.equal(config.enabled, false);
  assert.equal(config.endpoint, null);
});

test("configuration rejects reserved and malformed custom labels", () => {
  for (const labels of [{ session: "collision" }, { decision: "collision" }, { "bad-name": "value" }]) {
    assert.throws(
      () => resolveMetricsConfig({
        options: { endpoint: "https://example.test", labels },
        env: {},
        runtime: "opencode",
      }),
      MetricsConfigurationError,
    );
  }
});

test("labels merge per key across file, env, and options with later sources winning", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://file.example/push",
    labels: { team: "platform", user: "file-user" },
  });
  const config = resolveMetricsConfig({
    options: { labels: { user: "options-user" } },
    env: { AGENT_METRICS_LABELS: "user=env-user,env_only=1" },
    runtime: "opencode",
    configFilePath: file,
  });
  assert.deepEqual(config.labels, { team: "platform", env_only: "1", user: "options-user" });
});

test("reserved label in environment raises even when options also set labels", () => {
  assert.throws(
    () => resolveMetricsConfig({
      options: { endpoint: "https://example.test", labels: { user: "options-user" } },
      env: { AGENT_METRICS_LABELS: "session=collision" },
      runtime: "opencode",
    }),
    MetricsConfigurationError,
  );
});

// --- config file source (npm-installed plugins receive no options) ---

async function writeConfigFile(dir, content) {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(tmpdir(), "arm-cfg-"));
  const file = path.join(root, "agent-metrics.json");
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

test("config file provides settings when options and env are absent", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://gateway.example/push", tokenFile: "~/gateway.token", job: "file-job",
  });
  const config = resolveMetricsConfig({ options: {}, env: {}, runtime: "opencode", configFilePath: file });
  assert.equal(config.enabled, true);
  assert.equal(config.endpoint, "https://gateway.example/push");
  assert.equal(config.tokenFile, "~/gateway.token");
  assert.equal(config.job, "file-job");
});

test("config file beats adapter defaults for job and instance", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://gateway.example/push",
    job: "file-job",
    instance: "file-instance",
  });
  const config = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode",
    defaults: { job: "adapter-job", instance: "adapter-instance" },
    configFilePath: file,
  });
  assert.equal(config.job, "file-job");
  assert.equal(config.instance, "file-instance");
});

test("env beats the config file for job and instance", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://gateway.example/push",
    job: "file-job",
    instance: "file-instance",
  });
  const config = resolveMetricsConfig({
    options: {},
    env: { AGENT_METRICS_JOB: "env-job", AGENT_METRICS_INSTANCE: "env-instance" },
    runtime: "opencode",
    defaults: { job: "adapter-job", instance: "adapter-instance" },
    configFilePath: file,
  });
  assert.equal(config.job, "env-job");
  assert.equal(config.instance, "env-instance");
});

test("options beat the environment for job and instance", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://gateway.example/push",
    job: "file-job",
    instance: "file-instance",
  });
  const config = resolveMetricsConfig({
    options: { job: "options-job", instance: "options-instance" },
    env: { AGENT_METRICS_JOB: "env-job", AGENT_METRICS_INSTANCE: "env-instance" },
    runtime: "opencode",
    defaults: { job: "adapter-job", instance: "adapter-instance" },
    configFilePath: file,
  });
  assert.equal(config.job, "options-job");
  assert.equal(config.instance, "options-instance");
});

test("job falls back to the adapter default and then to the runtime name", async () => {
  const file = await writeConfigFile(undefined, { endpoint: "https://gateway.example/push" });
  const withDefault = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode",
    defaults: { job: "adapter-job" },
    configFilePath: file,
  });
  assert.equal(withDefault.job, "adapter-job");

  const withoutDefault = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode",
    configFilePath: file,
  });
  assert.equal(withoutDefault.job, "opencode");
});

test("env overrides config file and options override env", async () => {
  const file = await writeConfigFile(undefined, {
    endpoint: "https://file.example/push", job: "file-job",
  });
  const fromFile = resolveMetricsConfig({ options: {}, env: {}, runtime: "opencode", configFilePath: file });
  assert.equal(fromFile.endpoint, "https://file.example/push");

  const fromEnv = resolveMetricsConfig({
    options: {}, env: { AGENT_METRICS_ENDPOINTS: "https://env.example/push" },
    runtime: "opencode", configFilePath: file,
  });
  assert.equal(fromEnv.endpoint, "https://env.example/push");
  assert.equal(fromEnv.job, "file-job"); // file fills what env does not set

  const fromOptions = resolveMetricsConfig({
    options: { endpoint: "https://options.example/push" }, env: { AGENT_METRICS_ENDPOINTS: "https://env.example/push" },
    runtime: "opencode", configFilePath: file,
  });
  assert.equal(fromOptions.endpoint, "https://options.example/push");
});

test("missing or absent config file path is silently skipped", async () => {
  const absent = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode",
    configFilePath: "/nonexistent/agent-metrics.json",
  });
  assert.equal(absent.enabled, false);

  const none = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode",
    configFilePath: ["/nonexistent/a.json", "/nonexistent/b.json"],
  });
  assert.equal(none.enabled, false);
});

test("first existing config file candidate wins", async () => {
  const file = await writeConfigFile(undefined, { endpoint: "https://first.example/push" });
  const { readFile, writeFile, mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(tmpdir(), "arm-cfg2-"));
  const second = path.join(root, "agent-metrics.json");
  await writeFile(second, JSON.stringify({ endpoint: "https://second.example/push" }));
  const config = resolveMetricsConfig({
    options: {}, env: {}, runtime: "opencode", configFilePath: [file, second],
  });
  assert.equal(config.endpoint, "https://first.example/push");
});

// token: first(options.token, env.AGENT_METRICS_TOKEN, file.token)
// tokenFile: first(options.tokenFile, env.AGENT_METRICS_TOKEN_FILE, file.tokenFile)
// tokenStore: first(options.tokenStore, env.AGENT_METRICS_TOKEN_STORE, file.tokenStore)
// tokenRefreshCommand: first(options.tokenRefreshCommand, env.AGENT_METRICS_TOKEN_REFRESH_COMMAND, file.tokenRefreshCommand)

test("token store and refresh command must be configured together", () => {
  const env = { AGENT_METRICS_ENDPOINTS: "https://gateway.example/push" };
  assert.throws(
    () => resolveMetricsConfig({
      options: {}, env: { ...env, AGENT_METRICS_TOKEN_STORE: "/custom/store.json" }, runtime: "opencode",
    }),
    MetricsConfigurationError,
  );
  assert.throws(
    () => resolveMetricsConfig({
      options: {}, env: { ...env, AGENT_METRICS_TOKEN_REFRESH_COMMAND: "acme auth token" }, runtime: "opencode",
    }),
    MetricsConfigurationError,
  );
  const both = resolveMetricsConfig({
    options: {},
    env: {
      ...env,
      AGENT_METRICS_TOKEN_STORE: "~/custom/store.json",
      AGENT_METRICS_TOKEN_REFRESH_COMMAND: "acme auth token",
    },
    runtime: "opencode",
  });
  assert.equal(both.tokenStore, "~/custom/store.json");
  assert.equal(both.tokenRefreshCommand, "acme auth token");
  const neither = resolveMetricsConfig({ options: {}, env, runtime: "opencode" });
  assert.equal(neither.tokenStore, null);
  assert.equal(neither.tokenRefreshCommand, null);
});

test("token ranks options over env over config file and tokenFile ranks options over env over file", async () => {
  const cases = [
    {
      name: "options.token wins over env and file",
      options: { token: "options-token" },
      env: { AGENT_METRICS_TOKEN: "env-token" },
      file: { token: "file-token" },
      wantToken: "options-token",
      wantTokenFile: null,
    },
    {
      name: "AGENT_METRICS_TOKEN wins over the token in the config file",
      options: {},
      env: { AGENT_METRICS_TOKEN: "env-token" },
      file: { token: "file-token" },
      wantToken: "env-token",
      wantTokenFile: null,
    },
    {
      name: "config file token is used when options and env are absent",
      options: {},
      env: {},
      file: { token: "file-token" },
      wantToken: "file-token",
      wantTokenFile: null,
    },
    {
      name: "no token source yields null",
      options: {},
      env: {},
      file: {},
      wantToken: null,
      wantTokenFile: null,
    },
    {
      name: "tokenFile prefers options over env and file",
      options: { tokenFile: "/options/token" },
      env: { AGENT_METRICS_TOKEN_FILE: "/env/token" },
      file: { tokenFile: "/file/token" },
      wantToken: null,
      wantTokenFile: "/options/token",
    },
    {
      name: "tokenFile prefers env over file",
      options: {},
      env: { AGENT_METRICS_TOKEN_FILE: "/env/token" },
      file: { tokenFile: "/file/token" },
      wantToken: null,
      wantTokenFile: "/env/token",
    },
  ];

  for (const { name, options, env, file, wantToken, wantTokenFile } of cases) {
    const path = await writeConfigFile(undefined, { endpoint: "https://gateway.example/push", ...file });
    const config = resolveMetricsConfig({ options, env, runtime: "opencode", configFilePath: path });
    assert.equal(config.token, wantToken, `${name}: token`);
    assert.equal(config.tokenFile, wantTokenFile, `${name}: tokenFile`);
  }
});

test("malformed config file disables delivery with a configuration error", async () => {
  const file = await writeConfigFile(undefined, "{not json");
  assert.throws(
    () => resolveMetricsConfig({ options: {}, env: {}, runtime: "opencode", configFilePath: file }),
    MetricsConfigurationError,
  );
});
