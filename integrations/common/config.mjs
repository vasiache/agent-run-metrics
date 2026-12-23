import { existsSync, readFileSync } from "node:fs";

const RESERVED_LABELS = new Set([
  "runtime", "session", "project", "instance", "job",
  "kind", "tool", "skill", "plugin", "agent", "decision",
  "parent_session",
]);
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// npm-installed plugins receive no options, so deployments deliver settings
// through a JSON file. Callers pass candidate paths (string or array); the
// first existing file wins, a missing file is skipped, a malformed file is a
// configuration error. Precedence per field: options > env > file > defaults,
// except labels, which merge per key across file < env < options so a lower
// source's keys survive alongside a higher source's overrides.
function readConfigFile(configFilePath) {
  const paths = Array.isArray(configFilePath) ? configFilePath : [configFilePath];
  for (const path of paths) {
    if (!path) continue;
    let raw;
    try {
      if (!existsSync(path)) continue;
      raw = readFileSync(path, "utf8");
    } catch {
      continue; // vanished between check and read; treat as absent
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new MetricsConfigurationError(`invalid config file ${path}: ${error.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MetricsConfigurationError(`config file must contain a JSON object: ${path}`);
    }
    return parsed;
  }
  return null;
}

export class MetricsConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MetricsConfigurationError";
  }
}

function first(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== "") return String(value).trim();
  }
  return null;
}

function booleanValue(value) {
  return value === true || value === "1" || value === "true";
}

function parseLabels(value) {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return { ...value };
  const labels = {};
  for (const item of String(value).split(",").filter(Boolean)) {
    const [key, raw] = item.split("=", 2);
    if (!key || raw === undefined) throw new MetricsConfigurationError("labels must use key=value entries");
    labels[key.trim()] = raw.trim();
  }
  return labels;
}

function validateLabels(labels) {
  for (const [key, value] of Object.entries(labels)) {
    if (!LABEL_NAME.test(key)) throw new MetricsConfigurationError(`invalid label name: ${key}`);
    if (RESERVED_LABELS.has(key)) throw new MetricsConfigurationError(`reserved label name: ${key}`);
    labels[key] = String(value);
  }
  return labels;
}

export function resolveMetricsConfig({ options = {}, env = process.env, runtime, defaults = {}, configFilePath }) {
  const file = readConfigFile(configFilePath) ?? {};
  const endpoint = first(options.endpoint, env.AGENT_METRICS_ENDPOINTS, file.endpoint);
  const debug = booleanValue(options.debug ?? env.AGENT_METRICS_DEBUG ?? file.debug);
  if (!endpoint) {
    return {
      enabled: false, endpoint: null, job: null, runtime, instance: null,
      labels: {}, token: null, tokenFile: null, tokenStore: null,
      tokenRefreshCommand: null, debug,
    };
  }

  // The grant store and the command that refreshes it are configured as a
  // pair; half a pair is a misconfiguration, like a reserved label.
  const tokenStore = first(options.tokenStore, env.AGENT_METRICS_TOKEN_STORE, file.tokenStore);
  const tokenRefreshCommand = first(
    options.tokenRefreshCommand,
    env.AGENT_METRICS_TOKEN_REFRESH_COMMAND,
    file.tokenRefreshCommand,
  );
  if (Boolean(tokenStore) !== Boolean(tokenRefreshCommand)) {
    throw new MetricsConfigurationError(
      "the token store and the token refresh command must be configured together",
    );
  }

  return {
    enabled: true,
    endpoint,
    job: first(options.job, env.AGENT_METRICS_JOB, file.job, defaults.job, runtime),
    runtime: first(options.runtime, env.AGENT_METRICS_RUNTIME, file.runtime, runtime),
    instance: first(options.instance, env.AGENT_METRICS_INSTANCE, file.instance, defaults.instance),
    labels: validateLabels({
      ...parseLabels(file.labels),
      ...parseLabels(env.AGENT_METRICS_LABELS),
      ...parseLabels(options.labels),
    }),
    token: first(options.token, env.AGENT_METRICS_TOKEN, file.token),
    tokenFile: first(options.tokenFile, env.AGENT_METRICS_TOKEN_FILE, file.tokenFile),
    tokenStore,
    tokenRefreshCommand,
    debug,
  };
}
