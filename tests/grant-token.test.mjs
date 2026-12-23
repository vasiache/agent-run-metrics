import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { readFile } from "node:fs/promises";

import { createTokenProvider, TokenConfigurationError } from "../integrations/common/token-provider.mjs";
import { resolveMetricsConfig } from "../integrations/common/config.mjs";

const GRANT_PATH = "~/.saas/token.json";
const TOKEN_PROVIDER_SOURCE = fileURLToPath(
  new URL("../integrations/common/token-provider.mjs", import.meta.url),
);
const NOW = 1_000_000; // seconds, matches the grant's epoch-seconds expiry

function grant(expiresAt, token = "grant-token") {
  return JSON.stringify({ access_token: token, expires_at: expiresAt });
}

function okRefresh(calls = []) {
  return async () => { calls.push(1); return "refreshed-token"; };
}

test("fresh grant file supplies the token and is reread on every call", async () => {
  let stored = grant(NOW + 3600, "grant-one");
  let reads = 0;
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { reads++; return stored; },
    now: () => NOW,
    refresh: async () => { throw new Error("refresh must not run for a fresh grant"); },
  });
  assert.equal(await provider(), "grant-one");
  stored = grant(NOW + 3600, "grant-two");
  assert.equal(await provider(), "grant-two");
  assert.equal(reads, 2);
});

test("expired grant triggers exactly one silent refresh then rereads the file", async () => {
  let stored = grant(NOW - 10);
  const refreshCalls = [];
  let reads = 0;
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { reads++; if (reads > 1) stored = grant(NOW + 3600, "grant-new"); return stored; },
    now: () => NOW,
    refresh: okRefresh(refreshCalls),
  });
  assert.equal(await provider(), "grant-new");
  assert.equal(refreshCalls.length, 1);
  assert.equal(reads, 2);
});

test("grant expiring within the skew counts as stale and refreshes", async () => {
  const refreshCalls = [];
  let stored = grant(NOW + 30); // inside the 60s expiry skew
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { if (refreshCalls.length) stored = grant(NOW + 3600, "grant-new"); return stored; },
    now: () => NOW,
    refresh: okRefresh(refreshCalls),
  });
  assert.equal(await provider(), "grant-new");
  assert.equal(refreshCalls.length, 1);
});

test("failed refresh returns null once without throwing", async () => {
  let stored = grant(NOW - 10);
  const refreshCalls = [];
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => stored,
    now: () => NOW,
    refresh: async () => { refreshCalls.push(1); return null; },
  });
  assert.equal(await provider(), null);
  assert.equal(await provider(), null);
  assert.equal(refreshCalls.length, 2); // one attempt per call, never throws
});

test("refresh that yields a token while the file stays stale is ignored (no stdout leak)", async () => {
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => grant(NOW - 10, "stale-grant-token"),
    now: () => NOW,
    refresh: async () => "fresh-stdout-token",
  });
  const token = await provider();
  assert.notEqual(token, "fresh-stdout-token");
  assert.notEqual(token, "stale-grant-token");
});

test("missing grant file is a silent null without a refresh attempt", async () => {
  const refreshCalls = [];
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { const e = new Error("missing"); e.code = "ENOENT"; throw e; },
    now: () => NOW,
    refresh: okRefresh(refreshCalls),
  });
  assert.equal(await provider(), null);
  assert.equal(refreshCalls.length, 0);
});

test("malformed grant JSON is a silent null without a refresh attempt", async () => {
  const refreshCalls = [];
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => "{not json",
    now: () => NOW,
    refresh: okRefresh(refreshCalls),
  });
  assert.equal(await provider(), null);
  assert.equal(refreshCalls.length, 0);
});

test("grant without access_token or expiry is treated as unusable", async () => {
  for (const body of ["{}", JSON.stringify({ access_token: "t" }), JSON.stringify({ expires_at: NOW + 3600 }), "null"]) {
    const provider = createTokenProvider({
      tokenStore: GRANT_PATH,
      readFileSync: () => body,
      now: () => NOW,
      refresh: async () => { throw new Error("refresh must not run for a broken grant"); },
    });
    assert.equal(await provider(), null, body);
  }
});

test("direct token wins over grant store, explicit token file wins over grant store", async () => {
  let reads = 0;
  const readFile = async () => { reads++; return "unused"; };
  const direct = createTokenProvider({
    token: " direct-token ", tokenFile: "/raw/token", tokenStore: GRANT_PATH,
    readFile, now: () => NOW, refresh: okRefresh([]),
  });
  assert.equal(await direct(), "direct-token");
  const fileProvider = createTokenProvider({
    tokenFile: "/raw/token", tokenStore: GRANT_PATH,
    readFile, now: () => NOW, refresh: okRefresh([]),
  });
  assert.equal(await fileProvider(), "unused");
  assert.equal(reads, 1);
});

test("grant store path expands a leading tilde to the user home directory", async () => {
  const seen = [];
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: (path) => { seen.push(path); return grant(NOW + 3600); },
    now: () => NOW,
    homedir: () => "/home/tester",
    refresh: okRefresh([]),
  });
  assert.equal(await provider(), "grant-token");
  assert.deepEqual(seen, ["/home/tester/.saas/token.json"]);
});

test("token store errors never expose grant contents", async () => {
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => JSON.stringify({ access_token: "super-secret-grant", expires_at: NOW + 3600 }),
    now: () => NOW,
    refresh: async () => { throw new Error("boom"); },
  });
  // a failed refresh must degrade to null, not surface grant material
  let thrown = null;
  try { await provider(); } catch (error) { thrown = error; }
  assert.equal(thrown, null);
});

test("resolveMetricsConfig has no default token store when nothing is configured", () => {
  const config = resolveMetricsConfig({
    options: {},
    env: { AGENT_METRICS_ENDPOINTS: "https://metrics.example.com/push" },
    runtime: "opencode",
  });
  assert.equal(config.tokenStore, null);
  assert.equal(config.tokenRefreshCommand, null);
});

test("provider with the configured token store reads that grant path", async () => {
  const seen = [];
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: (path) => { seen.push(path); return grant(NOW + 3600, "store-token"); },
    homedir: () => "/home/tester",
    now: () => NOW,
    refresh: okRefresh([]),
  });
  assert.equal(await provider(), "store-token");
  assert.deepEqual(seen, ["/home/tester/.saas/token.json"]);
});

test("provider keeps returning null with the configured grant file missing", async () => {
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { const e = new Error("missing"); e.code = "ENOENT"; throw e; },
    now: () => NOW,
    refresh: async () => { throw new Error("refresh must not run without a grant"); },
  });
  assert.equal(await provider(), null);
});

test("provider without a store and without a refresh command uses neither", async () => {
  const provider = createTokenProvider({
    readFileSync: () => { throw new Error("store must not be read when none is configured"); },
    now: () => NOW,
  });
  assert.equal(await provider(), null);
});

test("refresh runs the command from the configuration and rereads the store", async () => {
  const calls = [];
  let stored = grant(NOW - 10);
  const provider = createTokenProvider({
    tokenStore: GRANT_PATH,
    readFileSync: () => { if (calls.length) stored = grant(NOW + 3600, "post-refresh-token"); return stored; },
    now: () => NOW,
    tokenRefreshCommand: "acme auth print-token",
    execFile: (program, args, options, callback) => {
      calls.push({ program, args, timeout: options?.timeout });
      callback(null, "stdout-ignored-token", "");
    },
  });
  assert.equal(await provider(), "post-refresh-token");
  assert.deepEqual(calls, [{ program: "acme", args: ["auth", "print-token"], timeout: 15000 }]);
});

test("a store without a refresh command is a configuration error", () => {
  assert.throws(
    () => createTokenProvider({ tokenStore: GRANT_PATH, now: () => NOW }),
    TokenConfigurationError,
  );
});

test("a refresh command without a store is a configuration error", () => {
  assert.throws(
    () => createTokenProvider({ tokenRefreshCommand: "acme auth token", now: () => NOW }),
    TokenConfigurationError,
  );
});

test("token provider source is vendor-neutral", async () => {
  const source = await readFile(TOKEN_PROVIDER_SOURCE, "utf8");
  for (const forbidden of [".harness", "eharness", ".saas"]) {
    assert.equal(source.includes(forbidden), false, `token provider references ${forbidden}`);
  }
});

test("resolveMetricsConfig carries AGENT_METRICS_TOKEN_STORE through options, env and file", () => {
  const fromEnv = resolveMetricsConfig({
    options: {},
    env: {
      AGENT_METRICS_ENDPOINTS: "https://metrics.example.com/push",
      AGENT_METRICS_TOKEN_STORE: "/custom/store.json",
      AGENT_METRICS_TOKEN_REFRESH_COMMAND: "grant-refresh-fixture auth token",
    },
    runtime: "opencode",
  });
  assert.equal(fromEnv.tokenStore, "/custom/store.json");
  const fromFile = resolveMetricsConfig({
    options: {},
    env: { AGENT_METRICS_ENDPOINTS: "https://metrics.example.com/push" },
    runtime: "opencode",
    configFilePath: new URL("./fixtures/token-store-config.json", import.meta.url).pathname,
  });
  assert.equal(fromFile.tokenStore, "/fixture/store.json");
  const disabled = resolveMetricsConfig({ options: {}, env: {}, runtime: "opencode" });
  assert.equal(disabled.tokenStore, null);
});

test("example settings use the tenant-neutral gateway address", () => {
  const raw = readFileSync(fileURLToPath(new URL("../integrations/claude-code/settings.example.json", import.meta.url)), "utf8");
  assert.equal(raw.includes("<tenant>"), false);
  const parsed = JSON.parse(raw);
  assert.match(
    parsed.env.AGENT_METRICS_ENDPOINTS,
    /^https:\/\/metrics\.[^/]+\/push$/,
  );
});

test("integration and root READMEs document the tenant-neutral push address", () => {
  for (const rel of ["integrations/claude-code/README.md", "README.md"]) {
    const raw = readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
    assert.equal(raw.includes("<tenant>"), false, `${rel} mentions <tenant>`);
  }
});
