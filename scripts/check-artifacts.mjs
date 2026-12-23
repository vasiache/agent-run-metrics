#!/usr/bin/env node
// check:artifacts — rebuild into a temporary root and verify the checked-in
// build artifacts are byte-identical. Only the three bundles are compared:
// dist/ also holds generated trees such as the packed layout (dist/plugin/),
// which are artifacts of other commands and must not fail this check.
// dist/ is intentionally untracked until the user commits, so a git-based
// diff cannot prove regeneration cleanliness.
// ARM_CHECK_DIST overrides the tree the bundles are compared against (tests).
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
const distDir = process.env.ARM_CHECK_DIST || path.join(root, "dist");
const BUNDLES = [
  "claude-code/push-metrics.mjs",
  "opencode/v1/plugin.js",
  "opencode/v1/core.embed.js",
];
const checkRoot = await mkdtemp(path.join(tmpdir(), "arm-artifacts-check-"));

let failure = null; // exit after cleanup: process.exit would skip the finally
try {
  const build = spawnSync(process.execPath, ["scripts/build.mjs"], {
    cwd: root,
    env: { ...process.env, ARM_DIST_ROOT: checkRoot },
    stdio: "inherit",
  });
  if (build.status !== 0) failure = `build failed with exit code ${build.status}`;

  if (!failure) {
    for (const rel of BUNDLES) {
      const fresh = await readFile(path.join(checkRoot, "dist", rel)).catch(() => null);
      const current = await readFile(path.join(distDir, rel)).catch(() => null);
      if (!fresh || !current || !fresh.equals(current)) {
        failure = `artifacts are stale: ${rel} differs; run \`npm run build\` and commit the regenerated dist/`;
        break;
      }
    }
  }
  if (!failure) console.log("artifacts are up to date");
} finally {
  await rm(checkRoot, { recursive: true, force: true }).catch(() => {});
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
