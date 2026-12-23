import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import packageJson from "../package.json" with { type: "json" };

// ---- verbatim port of the OpenCode plugin entrypoint resolver ----
// (third_party/js/opencode/packages/opencode/src/plugin/shared.ts:
// resolvePackageEntrypoint and the helpers it calls). The loader reads a
// package entrypoint only from an exports OBJECT with a "./server" key, or
// from the main field; a string exports is ignored.

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);

function resolveExportPath(raw, dir) {
  if (raw.startsWith("file://")) return fileURLToPath(raw);
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(dir, raw);
}

function extractExportValue(value) {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const key of ["import", "default"]) {
    const nested = value[key];
    if (typeof nested === "string") return nested;
  }
  return undefined;
}

function packageMain(pkg) {
  const value = pkg.json.main;
  if (typeof value !== "string") return;
  const next = value.trim();
  if (!next) return;
  return next;
}

// Filesystem.resolve (util/filesystem.ts): path.resolve + realpath, falling
// back to the unresolved path when the target does not exist yet
function filesystemResolve(p) {
  const resolved = path.resolve(p);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if (error.code === "ENOENT") return resolved;
    throw error;
  }
}

// Filesystem.contains (util/filesystem.ts): true when child lies inside parent
function filesystemContains(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function resolvePackageFile(spec, raw, kind, pkg) {
  const resolved = resolveExportPath(raw, pkg.dir);
  const root = filesystemResolve(pkg.dir);
  const next = filesystemResolve(resolved);
  if (!filesystemContains(root, next)) {
    throw new Error(`Plugin ${spec} resolved ${kind} entry outside plugin directory`);
  }
  return next;
}

function resolvePackagePath(spec, raw, kind, pkg) {
  return pathToFileURL(resolvePackageFile(spec, raw, kind, pkg)).href;
}

function resolvePackageEntrypoint(spec, kind, pkg) {
  const exports = pkg.json.exports;
  if (isRecord(exports)) {
    const raw = extractExportValue(exports[`./${kind}`]);
    if (raw) return resolvePackagePath(spec, raw, kind, pkg);
  }

  if (kind !== "server") return;
  const main = packageMain(pkg);
  if (!main) return;
  return resolvePackagePath(spec, main, kind, pkg);
}

// ---- checks ----

test("package.json exports point at the built opencode artifact", () => {
  assert.equal(packageJson.exports, "./dist/opencode/v1/plugin.js");
  assert.ok(
    existsSync(packageJson.exports),
    "exported artifact is missing; run npm run build",
  );
  assert.ok(
    Array.isArray(packageJson.files) && packageJson.files.includes("dist"),
    "npm package must ship the dist directory",
  );
  assert.ok(
    Array.isArray(packageJson.files) && packageJson.files.includes("plugin.json"),
    "npm package must ship the Agent Plugins manifest",
  );
});

test("package.json declares an entrypoint the OpenCode plugin loader resolves", () => {
  const packageRoot = fileURLToPath(new URL("..", import.meta.url));
  const pkg = {
    dir: packageRoot,
    pkg: path.join(packageRoot, "package.json"),
    json: packageJson,
  };

  const entry = resolvePackageEntrypoint(packageJson.name, "server", pkg);

  assert.ok(
    entry,
    'OpenCode loader resolves no server entrypoint: a string "exports" is ignored and "main" is missing',
  );
  assert.equal(
    entry,
    pathToFileURL(filesystemResolve(path.join(packageRoot, "dist/opencode/v1/plugin.js"))).href,
    "resolved entrypoint must be the built plugin artifact",
  );
});

test("plugin.json identifies the plugin and matches package.json version", async () => {
  const manifest = JSON.parse(await readFile("plugin.json", "utf8"));
  assert.equal(manifest.name, "agent-run-metrics");
  assert.match(manifest.$schema, /plugin\.schema\.json$/);
  assert.equal(manifest.version, packageJson.version);
});

test("core embed variant ships without export statements", () => {
  const embedPath = "dist/opencode/v1/core.embed.js";
  assert.ok(existsSync(embedPath), "embed bundle is missing; run npm run build");
  const text = readFileSync(embedPath, "utf8");
  assert.match(text, /__agentRunMetricsCore/, "embed must expose the core handle");
  assert.doesNotMatch(text, /(^|\n)export /, "embed bundle must not contain export statements");
});
