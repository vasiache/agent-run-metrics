import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const PACK = path.resolve("scripts/pack.mjs");
const HOOKS_JSON = path.resolve("integrations/claude-code/hooks.json");
const CLAUDE_BUNDLE = path.resolve("dist/claude-code/push-metrics.mjs");
const OPENCODE_BUNDLE = path.resolve("dist/opencode/v1/plugin.js");
const PKG = JSON.parse(await readFile(path.resolve("package.json"), "utf8"));

// plugin.js does not import core.embed.js as a separate file, so the layout
// ships exactly one opencode file. If the bundle ever starts importing it,
// this golden list must grow with it.
const GOLDEN_PATHS = [
  ".claude-plugin/plugin.json",
  "LICENSE",
  "README.md",
  "alerts/vmalert.yml",
  "claude-code/README.md",
  "claude-code/hooks.json",
  "claude-code/install.mjs",
  "claude-code/push-metrics.mjs",
  "claude-code/settings.example.json",
  "dashboards/agent-run-cost.json",
  "docs/adapter-template.md",
  "docs/metric-cardinality-reduction.md",
  "docs/metrics.md",
  "docs/receive-contract.md",
  "opencode/plugin.js",
  "package.json",
];

// Pack output must land inside dist/, never in the system temp directory.
function packRoot(name) {
  return path.join(ROOT, "dist", name);
}

function runPack(packRoot, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PACK], {
      cwd: ROOT,
      env: { ...process.env, ARM_PACK_ROOT: packRoot, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function walkPaths(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if ((await stat(full)).isDirectory()) out.push(...(await walkPaths(full, base)));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

async function sha256(file) {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

const FORBIDDEN = [".harness", "eharness", ".saas", "port_transport"];

async function assertLayout(pluginRoot) {
  // exact path set
  const paths = await walkPaths(pluginRoot);
  assert.deepEqual(paths, GOLDEN_PATHS);

  // byte-for-byte identities
  assert.equal(
    await readFile(path.join(pluginRoot, "claude-code/hooks.json"), "utf8"),
    await readFile(HOOKS_JSON, "utf8"),
    "hooks.json must ship byte-for-byte",
  );
  assert.equal(
    await readFile(path.join(pluginRoot, "claude-code/push-metrics.mjs"), "utf8"),
    await readFile(CLAUDE_BUNDLE, "utf8"),
    "claude hook must ship the built bundle byte-for-byte",
  );
  assert.equal(
    await readFile(path.join(pluginRoot, "opencode/plugin.js"), "utf8"),
    await readFile(OPENCODE_BUNDLE, "utf8"),
    "opencode plugin must ship the built bundle byte-for-byte",
  );

  // every {{plugin_dir}}/... path referenced by hooks.json exists
  const hooks = JSON.parse(await readFile(path.join(pluginRoot, "claude-code/hooks.json"), "utf8"));
  const referenced = new Set();
  for (const blocks of Object.values(hooks.hooks)) {
    for (const block of blocks) {
      for (const hook of block.hooks || []) {
        for (const m of String(hook.command).matchAll(/\{\{plugin_dir\}\}\/([^\s"]+)/g)) {
          referenced.add(m[1]);
        }
      }
    }
  }
  assert.ok(referenced.size > 0, "hooks.json must reference plugin_dir paths");
  for (const rel of referenced) {
    await stat(path.join(pluginRoot, rel)); // throws if missing
  }

  // bundles import only node:* builtins
  for (const rel of ["claude-code/push-metrics.mjs", "opencode/plugin.js"]) {
    const src = await readFile(path.join(pluginRoot, rel), "utf8");
    const specs = [...src.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g)]
      .flatMap((m) => [m[1], m[2], m[3]]).filter(Boolean);
    for (const spec of specs) {
      assert.ok(spec.startsWith("node:") || spec === "node:module",
        `${rel} must import only node:* builtins, got ${spec}`);
    }
  }

  // no forbidden substrings in shipped .js/.mjs
  for (const rel of paths.filter((p) => /\.m?js$/.test(p))) {
    const src = await readFile(path.join(pluginRoot, rel), "utf8");
    for (const needle of FORBIDDEN) {
      assert.equal(src.includes(needle), false, `${rel} must not contain ${needle}`);
    }
  }

  // manifest: copy of the root plugin.json, version aligned with package.json
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, ".claude-plugin/plugin.json"), "utf8"));
  const rootManifest = JSON.parse(await readFile(path.resolve("plugin.json"), "utf8"));
  assert.deepEqual(manifest, rootManifest);
  assert.equal(manifest.version, PKG.version);
  assert.equal(manifest.sourceCommit, undefined, "no sourceCommit without SOURCE_COMMIT");

  // generated package.json: minimal, entry point on the opencode bundle
  const opencodePkg = JSON.parse(await readFile(path.join(pluginRoot, "package.json"), "utf8"));
  assert.equal(opencodePkg.name, PKG.name);
  assert.equal(opencodePkg.version, PKG.version);
  assert.equal(opencodePkg.type, "module");
  assert.ok(
    opencodePkg.main === "./opencode/plugin.js" || opencodePkg.exports === "./opencode/plugin.js",
    "package.json must point at opencode/plugin.js",
  );
  assert.equal(opencodePkg.dependencies, undefined);
  assert.equal(opencodePkg.scripts, undefined);
  assert.equal(opencodePkg.repository, undefined);
  assert.equal(opencodePkg.author, undefined);
}

test("pack produces the full distributable layout", async () => {
  const out = packRoot("plugin-pack-test");
  await rm(out, { recursive: true, force: true });
  try {
    const r = await runPack(out);
    assert.equal(r.code, 0, r.stderr);
    await assertLayout(out);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("pack stamps sourceCommit only from SOURCE_COMMIT", async () => {
  const out = packRoot("plugin-pack-test-commit");
  await rm(out, { recursive: true, force: true });
  try {
    const r = await runPack(out, { SOURCE_COMMIT: "abc1234" });
    assert.equal(r.code, 0, r.stderr);
    const manifest = JSON.parse(await readFile(path.join(out, ".claude-plugin/plugin.json"), "utf8"));
    assert.equal(manifest.sourceCommit, "abc1234");
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

// Child-run scheme: ARM_PACK_TEST_ONLY=<test name> makes exactly that one
// guard test execute while the other guard tests skip, and the running test
// never spawns a child of its own — so a child suite is recursion-free and
// the guard tests are actually executed, never silently skipped.
const GUARD_NAME = "npm test leaves a previously packed dist/plugin untouched";
const PRESERVES_NAME = "guard preserves an existing sourceCommit stamp";
const RESTORES_NAME = "guard restores an absent dist/plugin";
const ONLY = process.env.ARM_PACK_TEST_ONLY;
const skipGuard = (name) => ONLY != null && ONLY !== name;
// strip NODE_TEST_CONTEXT: inherited from the runner it makes a spawned
// `node --test` behave as a test child and exit 0 without running the suite
const cleanEnv = (extra = {}) => {
  const { NODE_TEST_CONTEXT: _drop, ...env } = process.env;
  return { cwd: ROOT, env: { ...env, ...extra } };
};
// Every child run must prove it executed tests, not just exit 0: a runner
// env regression (NODE_TEST_CONTEXT leaking) produces an instant, silent,
// "successful" child. The TAP output is counted: "ok "/"not ok " lines.
// Output stays inside the assertion result — never printed to the console.
function runChildSuite(tapArgs, { env, minTests, exactTests, label }) {
  const child = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", ...tapArgs, path.resolve("tests/pack.test.mjs")],
    cleanEnv(env),
  );
  assert.equal(child.status, 0, `child suite must pass: ${label}\n${child.stderr}`);
  const executed = (child.stdout.toString().match(/^(?:not )?ok /gm) || []).length;
  if (exactTests != null) {
    assert.equal(executed, exactTests,
      `child suite executed ${executed} tests, expected exactly ${exactTests} (${label})`);
  }
  if (minTests != null) {
    assert.ok(executed >= minTests,
      `child suite executed ${executed} tests, expected at least ${minTests} (${label})`);
  }
  return child;
}
// child runs exactly the named guard test; the running test (ONLY set) never spawns a child
const runGuardChild = (name) =>
  runChildSuite(["--test-name-pattern", name], { env: { ARM_PACK_TEST_ONLY: name }, exactTests: 1, label: name });
// the guard's nested suite: only the non-guard tests (they are the ones that
// could touch dist/plugin); the sentinel skips every guard test, cutting recursion.
// Non-guard tests of this file: pack layout, sourceCommit, check:artifacts, deterministic.
const runNonGuardSuite = () =>
  runChildSuite([], { env: { ARM_PACK_TEST_ONLY: "(no guard tests)" }, minTests: 4, label: "nested suite" });

test("guard preserves an existing sourceCommit stamp", { skip: skipGuard(PRESERVES_NAME) }, async () => {
  const ZERO_SHA = "0".repeat(40);
  const layout = packRoot("plugin");
  const existed = existsSync(layout);
  let priorStamp;
  if (existed) {
    priorStamp = JSON.parse(await readFile(path.join(layout, ".claude-plugin/plugin.json"), "utf8")).sourceCommit;
  }
  await rm(layout, { recursive: true, force: true });
  try {
    assert.equal((await runPack(layout, { SOURCE_COMMIT: ZERO_SHA })).code, 0);
    const stamped = await hashTree(layout);

    runGuardChild(GUARD_NAME); // asserts pass status and that exactly 1 test executed
    assert.deepEqual(
      await hashTree(layout), stamped,
      "guard must not rebuild the stamped layout without its stamp",
    );
    const manifest = JSON.parse(await readFile(path.join(layout, ".claude-plugin/plugin.json"), "utf8"));
    assert.equal(manifest.sourceCommit, ZERO_SHA, "guard must preserve the sourceCommit stamp");
  } finally {
    // restore what this test found, stamp included
    if (!existed) await rm(layout, { recursive: true, force: true });
    else await runPack(layout, priorStamp ? { SOURCE_COMMIT: priorStamp } : {});
  }
  assert.equal(existsSync(layout), existed, "guard test must leave dist/plugin as it found it");
});

test("guard restores an absent dist/plugin", { skip: skipGuard(RESTORES_NAME) }, async () => {
  const layout = packRoot("plugin");
  const existed = existsSync(layout);
  let stamp;
  if (existed) {
    stamp = JSON.parse(await readFile(path.join(layout, ".claude-plugin/plugin.json"), "utf8")).sourceCommit;
  }
  await rm(layout, { recursive: true, force: true });
  try {
    runGuardChild(GUARD_NAME); // asserts pass status and that exactly 1 test executed
    assert.equal(existsSync(layout), false, "guard must not create dist/plugin out of nothing");
  } finally {
    // the setup removed a real layout — put it back the way it was found
    if (existed) await runPack(layout, stamp ? { SOURCE_COMMIT: stamp } : {});
  }
  assert.equal(existsSync(layout), existed, "guard test must leave dist/plugin as it found it");
});

test(GUARD_NAME, { skip: skipGuard(GUARD_NAME) }, async () => {
  // regression guard: an earlier version of this suite packed the default
  // dist/plugin and deleted it in cleanup, so a plain `npm test` destroyed
  // the assembled layout. The guard snapshots what it finds (existence, tree
  // hash, sourceCommit stamp) and restores exactly that state in finally.
  const layout = packRoot("plugin");
  const existed = existsSync(layout);
  let stamp;
  if (existed) {
    stamp = JSON.parse(await readFile(path.join(layout, ".claude-plugin/plugin.json"), "utf8")).sourceCommit;
  }
  const packEnv = stamp ? { SOURCE_COMMIT: stamp } : {};
  await rm(layout, { recursive: true, force: true });
  try {
    assert.equal((await runPack(layout, packEnv)).code, 0);
    const before = await hashTree(layout);

    runNonGuardSuite(); // asserts pass status and that ≥4 tests executed

    assert.deepEqual(await hashTree(layout), before,
      "running the pack tests must not touch an assembled dist/plugin");
    assert.equal(
      (await import("node:child_process")).spawnSync(
        process.execPath, [path.resolve("scripts/check-artifacts.mjs")], { cwd: ROOT, stdio: "ignore" },
      ).status, 0, "check:artifacts must pass with dist/plugin present",
    );
    assert.deepEqual(await hashTree(layout), before);
  } finally {
    // restore exactly what was there: absent — remove; stamped — repack with
    // the stamp; unstamped — repack plain. Never leave a state we did not find.
    if (!existed) {
      await rm(layout, { recursive: true, force: true });
    } else {
      await runPack(layout, packEnv);
    }
  }
});

test("check:artifacts ignores the packed layout but still catches stale bundles", async () => {
  const { spawnSync } = await import("node:child_process");
  const { copyFile, mkdir, appendFile } = await import("node:fs/promises");
  const runCheck = (extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.resolve("scripts/check-artifacts.mjs")], {
        cwd: ROOT,
        env: { ...process.env, ...extraEnv },
        stdio: ["ignore", "ignore", "ignore"],
      });
      child.on("error", reject);
      child.on("close", resolve);
    });

  // the packed layout sits inside dist/; the artifact check must not mistake
  // it for a stale build artifact. A throwaway root keeps the real
  // dist/plugin (the shipped deliverable) out of test cleanup.
  const layout = packRoot("plugin-ignore-test");
  await rm(layout, { recursive: true, force: true });
  const stale = packRoot("stale-check-test");
  await rm(stale, { recursive: true, force: true });
  try {
    assert.equal((await runPack(layout)).code, 0);
    assert.equal(await runCheck(), 0, "check:artifacts must pass with the layout present");

    // a stale bundle (simulated in a copy, real sources untouched) must fail
    await mkdir(path.join(stale, "dist/claude-code"), { recursive: true });
    for (const rel of ["claude-code/push-metrics.mjs", "opencode/v1/plugin.js", "opencode/v1/core.embed.js"]) {
      await mkdir(path.join(stale, "dist", path.dirname(rel)), { recursive: true });
      await copyFile(path.join(ROOT, "dist", rel), path.join(stale, "dist", rel));
    }
    await appendFile(path.join(stale, "dist/claude-code/push-metrics.mjs"), "\n// stale\n");
    assert.equal(
      await runCheck({ ARM_CHECK_DIST: path.join(stale, "dist") }),
      1,
      "check:artifacts must still fail on a stale bundle",
    );

    // the failed check must not leak its temporary rebuild root
    const leaked = (await readdir(tmpdir())).filter((n) => n.startsWith("arm-artifacts-check-"));
    assert.deepEqual(leaked, [], "failed check must clean up its temporary root");
  } finally {
    await rm(stale, { recursive: true, force: true });
    await rm(layout, { recursive: true, force: true });
  }
});

test("pack is deterministic: two runs into the same root produce identical files", async () => {
  const out = packRoot("plugin-pack-test-det");
  await rm(out, { recursive: true, force: true });
  try {
    assert.equal((await runPack(out)).code, 0);
    const first = await hashTree(out);

    assert.equal((await runPack(out)).code, 0); // pack cleans its own root
    const second = await hashTree(out);

    assert.deepEqual(Object.keys(second), Object.keys(first));
    for (const [rel, hash] of Object.entries(first)) {
      assert.equal(second[rel], hash, rel);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

async function hashTree(dir) {
  const out = {};
  for (const rel of await walkPaths(dir)) out[rel] = await sha256(path.join(dir, rel));
  return out;
}
