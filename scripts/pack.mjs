#!/usr/bin/env node
// pack — assemble the installable plugin layout under dist/plugin/.
//
// The public catalog ships this directory as-is; nothing on the client
// machine rebuilds it. Sources with relative imports never enter the layout:
// only the self-contained bundles from dist/ do.
//
//   npm run pack                      # assemble dist/plugin/
//   SOURCE_COMMIT=<sha> npm run pack  # stamp "sourceCommit" into the manifest
//
// Deterministic: two runs on the same tree produce byte-identical files and
// the same path set. The layout is stale-check gated: if dist/ is out of
// date relative to integrations/, packing fails via `check:artifacts`.
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const read = (p) => readFile(path.join(root, p), "utf8");

const pkg = JSON.parse(await read("package.json"));

// clean output root first (ARM_PACK_ROOT lets tests pack inside dist/): the
// stale gate below rebuilds and compares the three bundles byte-for-byte, so
// a previous layout must not shadow them when the check runs
const packRoot = process.env.ARM_PACK_ROOT || path.join(root, "dist", "plugin");
await rm(packRoot, { recursive: true, force: true });

// 1. stale gate: reuse the existing regeneration check, never a copy of it.
const check = spawnSync(process.execPath, ["scripts/check-artifacts.mjs"], { cwd: root, stdio: "inherit" });
if (check.status !== 0) process.exit(check.status ?? 1);
await mkdir(packRoot, { recursive: true });

// 3. copy static trees and files
await cp(path.join(root, "LICENSE"), path.join(packRoot, "LICENSE"));
await cp(path.join(root, "README.md"), path.join(packRoot, "README.md"));
for (const dir of ["alerts", "dashboards"]) {
  await cp(path.join(root, dir), path.join(packRoot, dir), { recursive: true });
}
// docs: explicit allowlist — the packaged layout is pinned at 15 paths
// (tests/pack.test.mjs golden list); repo-only documents (e.g.
// docs/receive-contract.md) stay out of the distribution.
for (const f of ["adapter-template.md", "metric-cardinality-reduction.md", "metrics.md"]) {
  await cp(path.join(root, "docs", f), path.join(packRoot, "docs", f));
}
await mkdir(path.join(packRoot, "claude-code"), { recursive: true });
for (const f of ["hooks.json", "install.mjs", "README.md", "settings.example.json"]) {
  await cp(path.join(root, "integrations/claude-code", f), path.join(packRoot, "claude-code", f));
}
await cp(path.join(root, "dist/claude-code/push-metrics.mjs"), path.join(packRoot, "claude-code/push-metrics.mjs"));
await mkdir(path.join(packRoot, "opencode"), { recursive: true });
await cp(path.join(root, "dist/opencode/v1/plugin.js"), path.join(packRoot, "opencode/plugin.js"));

// 4. manifest: single copy of the root plugin.json, optionally stamped
const manifest = JSON.parse(await read("plugin.json"));
if (process.env.SOURCE_COMMIT) manifest.sourceCommit = process.env.SOURCE_COMMIT;
await mkdir(path.join(packRoot, ".claude-plugin"), { recursive: true });
await writeFile(
  path.join(packRoot, ".claude-plugin/plugin.json"),
  JSON.stringify(manifest, null, 2) + "\n",
);

// 5. minimal package.json so OpenCode loads the directory as a plugin
// package (entry point on the bundled opencode plugin; no deps, no scripts)
await writeFile(
  path.join(packRoot, "package.json"),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      type: "module",
      main: "./opencode/plugin.js",
      exports: "./opencode/plugin.js",
    },
    null,
    2,
  ) + "\n",
);

// 6. sanity: every path the shipped hooks.json references must exist
const hooks = JSON.parse(await readFile(path.join(packRoot, "claude-code/hooks.json"), "utf8"));
for (const blocks of Object.values(hooks.hooks)) {
  for (const block of blocks) {
    for (const hook of block.hooks || []) {
      for (const m of String(hook.command).matchAll(/\{\{plugin_dir\}\}\/([^\s"]+)/g)) {
        if (!existsSync(path.join(packRoot, m[1]))) {
          console.error(`pack: hooks.json references missing layout path: ${m[1]}`);
          process.exit(1);
        }
      }
    }
  }
}

console.log(`packed: ${path.relative(root, packRoot)} (${manifest.name} ${manifest.version})`);
