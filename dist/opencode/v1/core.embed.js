// integrations/opencode/plugin.js
import { basename, join } from "node:path";
import { homedir, hostname } from "node:os";

// integrations/common/config.mjs
import { existsSync, readFileSync } from "node:fs";
var RESERVED_LABELS = /* @__PURE__ */ new Set([
  "runtime",
  "session",
  "project",
  "instance",
  "job",
  "kind",
  "tool",
  "skill",
  "plugin",
  "agent",
  "decision",
  "parent_session"
]);
var LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
function readConfigFile(configFilePath) {
  const paths = Array.isArray(configFilePath) ? configFilePath : [configFilePath];
  for (const path of paths) {
    if (!path) continue;
    let raw;
    try {
      if (!existsSync(path)) continue;
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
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
var MetricsConfigurationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "MetricsConfigurationError";
  }
};
function first(...values) {
  for (const value of values) {
    if (value !== void 0 && value !== null && String(value).trim() !== "") return String(value).trim();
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
    if (!key || raw === void 0) throw new MetricsConfigurationError("labels must use key=value entries");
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
function resolveMetricsConfig({ options = {}, env = process.env, runtime, defaults = {}, configFilePath }) {
  const file = readConfigFile(configFilePath) ?? {};
  const endpoint = first(options.endpoint, env.AGENT_METRICS_ENDPOINTS, file.endpoint);
  const debug = booleanValue(options.debug ?? env.AGENT_METRICS_DEBUG ?? file.debug);
  if (!endpoint) {
    return {
      enabled: false,
      endpoint: null,
      job: null,
      runtime,
      instance: null,
      labels: {},
      token: null,
      tokenFile: null,
      tokenStore: null,
      tokenRefreshCommand: null,
      debug
    };
  }
  const tokenStore = first(options.tokenStore, env.AGENT_METRICS_TOKEN_STORE, file.tokenStore);
  const tokenRefreshCommand = first(
    options.tokenRefreshCommand,
    env.AGENT_METRICS_TOKEN_REFRESH_COMMAND,
    file.tokenRefreshCommand
  );
  if (Boolean(tokenStore) !== Boolean(tokenRefreshCommand)) {
    throw new MetricsConfigurationError(
      "the token store and the token refresh command must be configured together"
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
      ...parseLabels(options.labels)
    }),
    token: first(options.token, env.AGENT_METRICS_TOKEN, file.token),
    tokenFile: first(options.tokenFile, env.AGENT_METRICS_TOKEN_FILE, file.tokenFile),
    tokenStore,
    tokenRefreshCommand,
    debug
  };
}

// integrations/common/token-provider.mjs
import { readFile as defaultReadFile } from "node:fs/promises";
import { readFileSync as defaultReadFileSync } from "node:fs";
import { homedir as defaultHomedir } from "node:os";
import { execFile as defaultExecFile } from "node:child_process";
import { promisify } from "node:util";
function resolveTokenPath(path, homedir2) {
  if (path.startsWith("~/")) return `${homedir2()}/${path.slice(2)}`;
  return path;
}
var TokenConfigurationError = class extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "TokenConfigurationError";
  }
};
var EXPIRY_SKEW_SECONDS = 60;
var REFRESH_TIMEOUT_MS = 15e3;
function defaultRefresh({ refreshCommand, execFile = defaultExecFile } = {}) {
  const [program, ...args] = String(refreshCommand).trim().split(/\s+/);
  const run = promisify(execFile);
  return async () => {
    try {
      const { stdout } = await run(program, args, { timeout: REFRESH_TIMEOUT_MS });
      const value = String(stdout).trim();
      return value || null;
    } catch {
      return null;
    }
  };
}
function parseGrant(contents) {
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const token = typeof parsed.access_token === "string" ? parsed.access_token.trim() : "";
  const expiresAt = typeof parsed.expires_at === "number" ? parsed.expires_at : NaN;
  if (!token || !Number.isFinite(expiresAt)) return null;
  return { token, expiresAt };
}
function createTokenProvider({
  token,
  tokenFile,
  tokenStore,
  tokenRefreshCommand,
  readFile = defaultReadFile,
  readFileSync: readFileSync2 = defaultReadFileSync,
  homedir: homedir2 = defaultHomedir,
  now = () => Date.now() / 1e3,
  refresh,
  execFile = defaultExecFile
} = {}) {
  const direct = typeof token === "string" ? token.trim() : "";
  if (direct) return async () => direct;
  const hasStore = typeof tokenStore === "string" && tokenStore.trim() !== "";
  const hasCommand = refresh != null || typeof tokenRefreshCommand === "string" && tokenRefreshCommand.trim() !== "";
  if (hasStore !== hasCommand) {
    throw new TokenConfigurationError(
      "the token store and the token refresh command must be configured together"
    );
  }
  const grantRefresh = refresh ?? (hasCommand ? defaultRefresh({ refreshCommand: tokenRefreshCommand, execFile }) : async () => null);
  if (!tokenFile && !tokenStore) return async () => null;
  if (tokenFile) {
    return async () => {
      let contents;
      try {
        contents = await readFile(resolveTokenPath(tokenFile, homedir2), "utf8");
      } catch (error) {
        throw new TokenConfigurationError("configured token file could not be read", { cause: error });
      }
      const resolved = String(contents).trim();
      if (!resolved) throw new TokenConfigurationError("configured token file is empty");
      return resolved;
    };
  }
  const storePath = resolveTokenPath(tokenStore, homedir2);
  const readFreshGrant = () => {
    let contents;
    try {
      contents = readFileSync2(storePath, "utf8");
    } catch {
      return { token: null, stale: false };
    }
    const grant = parseGrant(contents);
    if (!grant) return { token: null, stale: false };
    if (grant.expiresAt > now() + EXPIRY_SKEW_SECONDS) return { token: grant.token, stale: false };
    return { token: null, stale: true };
  };
  return () => {
    const first2 = readFreshGrant();
    if (first2.token) return first2.token;
    if (!first2.stale) return null;
    return (async () => {
      await grantRefresh();
      return readFreshGrant().token;
    })();
  };
}

// integrations/common/metrics-endpoint.mjs
import os from "node:os";
function buildMetricsPushUrl({ endpoint, job, instance, labels = {} }) {
  if (!endpoint) return null;
  const base = String(endpoint);
  const suffix = Object.entries(labels).map(([key, value]) => `/${encodeURIComponent(key)}/${encodeURIComponent(value)}`).join("");
  return `${base.replace(/\/+$/, "")}/metrics/job/${encodeURIComponent(job)}/instance/${encodeURIComponent(instance || os.hostname())}${suffix}`;
}
var MAX_SERIES_PER_BODY = 1e3;
var MAX_BODY_BYTES = 1e6;
var ALWAYS_KEEP_SAMPLE = /^agent_(context_max_tokens|run_duration_seconds|session_[a-z_]+)\{/;
function capBody(body) {
  const groups = [];
  let current = null;
  for (const line of body.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# ")) {
      current = { header: line, samples: [] };
      groups.push(current);
      continue;
    }
    if (!current) {
      current = { header: null, samples: [] };
      groups.push(current);
    }
    current.samples.push(line);
  }
  const total = groups.reduce((sum, g) => sum + g.samples.length, 0);
  if (total <= MAX_SERIES_PER_BODY && body.length <= MAX_BODY_BYTES) {
    return { body, truncated: false, kept: total };
  }
  const budget = { series: MAX_SERIES_PER_BODY, bytes: MAX_BODY_BYTES };
  const kept = groups.map(() => []);
  const charge = (groupIndex, sample) => {
    const group = groups[groupIndex];
    if (kept[groupIndex].length === 0 && group.header) {
      budget.bytes -= group.header.length + 1;
    }
    kept[groupIndex].push(sample);
    budget.series -= 1;
    budget.bytes -= sample.length + 1;
  };
  for (let gi = 0; gi < groups.length; gi++) {
    for (const sample of groups[gi].samples) {
      if (ALWAYS_KEEP_SAMPLE.test(sample)) charge(gi, sample);
    }
  }
  for (let gi = 0; gi < groups.length; gi++) {
    for (const sample of groups[gi].samples) {
      if (kept[gi].includes(sample)) continue;
      if (budget.series <= 0 || budget.bytes < sample.length + 1) continue;
      charge(gi, sample);
    }
  }
  const lines = [];
  let emitted = 0;
  for (let gi = 0; gi < groups.length; gi++) {
    if (!kept[gi].length) continue;
    if (groups[gi].header) lines.push(groups[gi].header);
    for (const sample of kept[gi]) {
      lines.push(sample);
      emitted += 1;
    }
  }
  return { body: lines.join("\n") + "\n", truncated: true, kept: emitted };
}
function createMetricsPushClient({
  config,
  tokenProvider = async () => null,
  fetchImpl = fetch,
  timeoutMs = 5e3,
  logger = console.error
} = {}) {
  function debug(message) {
    if (config.debug) logger(`[agent-run-metrics] ${message}`);
  }
  return {
    async push({ labels, body }) {
      if (!config.enabled) return false;
      try {
        const token = await tokenProvider();
        const url = buildMetricsPushUrl({
          endpoint: config.endpoint,
          job: config.job,
          instance: config.instance,
          labels
        });
        if (!url) {
          debug("push skipped because endpoint configuration is invalid");
          return false;
        }
        const capped = capBody(body);
        if (capped.truncated) {
          debug(`body truncated: kept ${capped.kept} of ${body.split("\n").filter((l) => l && !l.startsWith("#")).length} series, ${capped.body.length} of ${body.length} bytes`);
        }
        const headers = { "Content-Type": "text/plain" };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: capped.body,
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          debug(`push failed with HTTP ${response.status}`);
          return false;
        }
        return true;
      } catch {
        debug("push failed");
        return false;
      }
    }
  };
}

// integrations/common/session-aggregator.mjs
function sessionKey(projectKey, sessionID) {
  return `${projectKey}\0${sessionID}`;
}
var ZERO_USAGE = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };
function usageTotal(usage = {}) {
  return {
    input: usage.input || 0,
    output: usage.output || 0,
    reasoning: usage.reasoning || 0,
    cache_read: usage.cache?.read || usage.cacheRead || 0,
    cache_write: usage.cache?.write || usage.cacheWrite || 0
  };
}
function createSessionAggregator({ maxSessions = 1e3, maxMessages = 1e3 } = {}) {
  const sessions = /* @__PURE__ */ new Map();
  const revisions = /* @__PURE__ */ new Map();
  let epoch = 0;
  function touch(state) {
    sessions.delete(state.key);
    sessions.set(state.key, state);
  }
  function bumpRevision(key) {
    revisions.set(key, (revisions.get(key) || 0) + 1);
  }
  function evictSessions() {
    let evicted = false;
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
      revisions.delete(oldest);
      evicted = true;
    }
    if (evicted) epoch++;
  }
  function ensureState(event, key) {
    let state = sessions.get(key);
    if (!state) {
      state = {
        key,
        sessionLabel: String(event.sessionID),
        projectLabel: event.project.label || event.project.key,
        parentSessionID: void 0,
        agentName: void 0,
        tokens: {},
        tools: {},
        skills: {},
        toolDurationMs: {},
        edits: { added: 0, deleted: 0 },
        permissions: {},
        contextMax: 0,
        startedAt: typeof event.time === "number" ? event.time : 0,
        messages: /* @__PURE__ */ new Map()
      };
      sessions.set(key, state);
      bumpRevision(key);
      evictSessions();
    }
    touch(state);
    return state;
  }
  function applySessionMeta(state, event) {
    let changed = false;
    if (event.parentSessionID && state.parentSessionID !== event.parentSessionID) {
      state.parentSessionID = String(event.parentSessionID);
      changed = true;
    }
    if (event.agentName && state.agentName !== event.agentName) {
      state.agentName = String(event.agentName);
      changed = true;
    }
    if (changed) bumpRevision(state.key);
  }
  function apply(event) {
    if (!event?.project?.key || !event?.sessionID) return;
    if (event.type === "session.idle") return;
    const key = sessionKey(event.project.key, event.sessionID);
    if (event.type === "session.meta") {
      const state2 = ensureState(event, key);
      applySessionMeta(state2, event);
      return;
    }
    if (event.type === "tool.finished") {
      if (!event.tool) return;
      const state2 = ensureState(event, key);
      applySessionMeta(state2, event);
      state2.tools[event.tool] = (state2.tools[event.tool] || 0) + 1;
      if (event.skill) {
        state2.skills[event.skill] = (state2.skills[event.skill] || 0) + 1;
      }
      if (typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs > 0) {
        state2.toolDurationMs[event.tool] = (state2.toolDurationMs[event.tool] || 0) + event.durationMs;
      }
      bumpRevision(key);
      return;
    }
    if (event.type === "file.edited") {
      const added = typeof event.added === "number" && Number.isFinite(event.added) && event.added > 0 ? event.added : 0;
      const deleted = typeof event.deleted === "number" && Number.isFinite(event.deleted) && event.deleted > 0 ? event.deleted : 0;
      if (!added && !deleted) return;
      const state2 = ensureState(event, key);
      applySessionMeta(state2, event);
      state2.edits.added += added;
      state2.edits.deleted += deleted;
      bumpRevision(key);
      return;
    }
    if (event.type === "permission.decided") {
      if (event.decision !== "allow" && event.decision !== "deny") return;
      const state2 = ensureState(event, key);
      applySessionMeta(state2, event);
      state2.permissions[event.decision] = (state2.permissions[event.decision] || 0) + 1;
      bumpRevision(key);
      return;
    }
    if (event.type !== "message.usage" || !event.messageID) return;
    const state = ensureState(event, key);
    applySessionMeta(state, event);
    const total = usageTotal(event.usage);
    const seen = state.messages.get(event.messageID) || ZERO_USAGE;
    let changed = false;
    for (const [kind, value] of Object.entries(total)) {
      const growth = Math.max(0, value - (seen[kind] || 0));
      if (growth > 0) {
        state.tokens[kind] = (state.tokens[kind] || 0) + growth;
        changed = true;
      }
    }
    const context = total.input + total.cache_read + total.cache_write;
    if (context > state.contextMax) {
      state.contextMax = context;
      changed = true;
    }
    if (!state.messages.has(event.messageID) || changed) {
      const remembered = state.messages.get(event.messageID);
      state.messages.delete(event.messageID);
      const maxima = {};
      for (const [kind, value] of Object.entries(total)) {
        maxima[kind] = Math.max(value, remembered?.[kind] ?? 0);
      }
      state.messages.set(event.messageID, maxima);
      while (state.messages.size > maxMessages) {
        state.messages.delete(state.messages.keys().next().value);
      }
    }
    if (changed) bumpRevision(key);
  }
  function snapshot(project, sessionID, now = Date.now()) {
    if (!project?.key || !sessionID) return null;
    const state = sessions.get(sessionKey(project.key, sessionID));
    if (!state) return null;
    touch(state);
    return {
      tokens: { ...state.tokens },
      tools: { ...state.tools },
      skills: { ...state.skills },
      toolDurationMs: { ...state.toolDurationMs },
      edits: { ...state.edits },
      permissions: { ...state.permissions },
      contextMax: state.contextMax,
      parentSessionID: state.parentSessionID,
      agentName: state.agentName,
      durationSeconds: Math.max(0, Math.round((now - state.startedAt) / 1e3))
    };
  }
  function has(key) {
    return sessions.has(key);
  }
  function revision(key) {
    return revisions.get(key) || 0;
  }
  function generation() {
    return epoch;
  }
  return { apply, snapshot, has, revision, generation };
}

// integrations/common/prometheus.mjs
function esc(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}
function renderPrometheus({
  labels = {},
  tokens = {},
  tools = {},
  skills = {},
  toolDurationMs = {},
  edits = {},
  permissions = {},
  contextMax = 0,
  durationSeconds = 0,
  subagent = void 0
}) {
  const labelStr = Object.entries(labels).map(([k, v]) => `${esc(k)}="${esc(v)}"`).join(",");
  const withLabels = (extra) => `{${labelStr ? labelStr + "," : ""}${extra}}`;
  const bare = labelStr ? `{${labelStr}}` : "";
  const lines = [];
  const tokenFamily = subagent?.agent ? "agent_subagent_tokens_total" : "agent_tokens_total";
  const tokenLabels = subagent?.agent ? `agent="${esc(subagent.agent)}",` : "";
  const tokenEntries = Object.entries(tokens);
  if (tokenEntries.length) {
    lines.push(`# TYPE ${tokenFamily} counter`);
    for (const [kind, value] of tokenEntries) {
      lines.push(`${tokenFamily}${withLabels(`${tokenLabels}kind="${esc(kind)}"`)} ${value}`);
    }
  }
  const toolEntries = Object.entries(tools);
  if (toolEntries.length) {
    lines.push("# TYPE agent_tool_calls_total counter");
    for (const [tool, value] of toolEntries) {
      lines.push(`agent_tool_calls_total${withLabels(`tool="${esc(tool)}"`)} ${value}`);
    }
  }
  const skillEntries = Object.entries(skills);
  if (skillEntries.length) {
    lines.push("# TYPE agent_skill_calls_total counter");
    for (const [skill, value] of skillEntries) {
      lines.push(`agent_skill_calls_total${withLabels(`skill="${esc(skill)}"`)} ${value}`);
    }
  }
  const editEntries = Object.entries(edits).filter(([, value]) => value > 0);
  if (editEntries.length) {
    lines.push("# TYPE agent_file_edits_total counter");
    for (const [kind, value] of editEntries) {
      lines.push(`agent_file_edits_total${withLabels(`kind="${esc(kind)}"`)} ${value}`);
    }
  }
  const permissionEntries = Object.entries(permissions).filter(([, value]) => value > 0);
  if (permissionEntries.length) {
    lines.push("# TYPE agent_permission_decisions_total counter");
    for (const [decision, value] of permissionEntries) {
      lines.push(`agent_permission_decisions_total${withLabels(`decision="${esc(decision)}"`)} ${value}`);
    }
  }
  const durationEntries = Object.entries(toolDurationMs).filter(([, value]) => value > 0);
  if (durationEntries.length) {
    lines.push("# TYPE agent_tool_duration_seconds_total counter");
    for (const [tool, value] of durationEntries) {
      const seconds = Math.round(value / 1e3 * 1e3) / 1e3;
      lines.push(`agent_tool_duration_seconds_total${withLabels(`tool="${esc(tool)}"`)} ${seconds}`);
    }
  }
  lines.push(`# TYPE agent_context_max_tokens gauge`);
  lines.push(`agent_context_max_tokens${bare} ${contextMax}`);
  lines.push(`# TYPE agent_run_duration_seconds gauge`);
  lines.push(`agent_run_duration_seconds${bare} ${durationSeconds}`);
  return lines.join("\n") + "\n";
}

// integrations/common/event-metrics.mjs
var THROTTLE_MS = 15e3;
var MAX_PUSHES_PER_MINUTE = 60;
var FAILURE_PAUSE_BASE_MS = 1e3;
var MAX_FAILURE_PAUSE_MS = 6e4;
var FINAL_RETRY_PAUSE_MS = 1e3;
var defaultScheduler = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle);
  }
};
function createEventMetrics({
  config,
  client,
  aggregator,
  clock = { now: () => Date.now() },
  scheduler = defaultScheduler,
  maxSessions = 1e3
} = {}) {
  const sessions = /* @__PURE__ */ new Map();
  const inFlight = /* @__PURE__ */ new Set();
  let disposed = false;
  const startWindow = [];
  let consecutiveFailures = 0;
  let nextAdmitAt = 0;
  function failurePauseMs() {
    if (consecutiveFailures < 2) return 0;
    return Math.min(FAILURE_PAUSE_BASE_MS * 2 ** (consecutiveFailures - 2), MAX_FAILURE_PAUSE_MS);
  }
  function admit(now, { final = false } = {}) {
    while (startWindow.length && startWindow[0] <= now - 6e4) startWindow.shift();
    if (!final) {
      if (startWindow.length >= MAX_PUSHES_PER_MINUTE) return false;
      if (now < nextAdmitAt) return false;
    }
    startWindow.push(now);
    return true;
  }
  function recordOutcome(delivered, now) {
    if (delivered) {
      consecutiveFailures = 0;
      nextAdmitAt = 0;
      return;
    }
    consecutiveFailures += 1;
    nextAdmitAt = now + failurePauseMs();
  }
  function stateFor(event) {
    const key = sessionKey(event.project.key, event.sessionID);
    let state = sessions.get(key);
    if (!state) {
      state = {
        key,
        project: event.project,
        sessionID: String(event.sessionID),
        projectLabel: event.project.label || event.project.key,
        active: false,
        renderedRevision: 0,
        deliveredRevision: 0,
        epoch: aggregator.generation ? aggregator.generation() : 0,
        lastPushAt: -THROTTLE_MS,
        // first delivery is never throttled
        timer: null
      };
      sessions.set(key, state);
      evictDeliveryState();
    }
    sessions.delete(key);
    sessions.set(key, state);
    return state;
  }
  function evictDeliveryState() {
    if (sessions.size <= maxSessions) return;
    for (const [key, state] of sessions) {
      if (sessions.size <= maxSessions) break;
      if (state.active || state.timer) continue;
      sessions.delete(key);
    }
  }
  function currentRevision(state) {
    const epoch = aggregator.generation ? aggregator.generation() : 0;
    if (epoch !== state.epoch) {
      state.epoch = epoch;
      state.deliveredRevision = 0;
    }
    return aggregator.revision(state.key);
  }
  async function push(state, { final = false } = {}) {
    if (state.active || disposed && !final) return false;
    if (!admit(clock.now(), { final })) return false;
    state.active = true;
    const renderedRevision = currentRevision(state);
    state.renderedRevision = renderedRevision;
    const delivery = (async () => {
      const snapshot = aggregator.snapshot(state.project, state.sessionID, clock.now());
      if (snapshot) {
        const labels = {
          ...config.labels,
          runtime: config.runtime,
          session: state.sessionID,
          project: state.projectLabel,
          // the session that owns the work: the parent for a subagent,
          // the session itself for a main session
          parent_session: snapshot.parentSessionID || state.sessionID
        };
        const body = renderPrometheus({
          labels,
          tokens: snapshot.tokens,
          tools: snapshot.tools,
          skills: snapshot.skills,
          toolDurationMs: snapshot.toolDurationMs,
          edits: snapshot.edits,
          permissions: snapshot.permissions,
          contextMax: snapshot.contextMax,
          durationSeconds: snapshot.durationSeconds,
          subagent: snapshot.parentSessionID ? { agent: snapshot.agentName || "unknown" } : void 0
        });
        const delivered = await client.push({ labels, body });
        recordOutcome(delivered, clock.now());
        if (delivered) state.deliveredRevision = renderedRevision;
        return delivered;
      }
      return false;
    })();
    const tracked = delivery.finally(() => {
      state.active = false;
      inFlight.delete(tracked);
      if (!disposed && currentRevision(state) > renderedRevision) {
        scheduleTimer(state, 0);
      }
    });
    inFlight.add(tracked);
    await tracked;
    return delivery;
  }
  function scheduleTimer(state, wait) {
    if (state.timer) return;
    state.timer = scheduler.setTimeout(() => {
      state.timer = null;
      state.lastPushAt = clock.now();
      push(state);
    }, wait);
  }
  function handle(event) {
    aggregator.apply(event);
    if (disposed || !config.enabled) return;
    if (!event?.project?.key || !event?.sessionID) return;
    if (event.type === "session.idle") return;
    const state = stateFor(event);
    if (currentRevision(state) <= state.deliveredRevision) return;
    if (state.active) return;
    const wait = state.lastPushAt + THROTTLE_MS - clock.now();
    if (wait <= 0) {
      state.lastPushAt = clock.now();
      push(state);
      return;
    }
    scheduleTimer(state, wait);
  }
  async function flush({ project, sessionID }) {
    if (disposed || !project?.key || !sessionID) return;
    const state = sessions.get(sessionKey(project.key, sessionID));
    if (!state || state.active) return;
    if (currentRevision(state) <= state.deliveredRevision) return;
    if (state.timer) {
      scheduler.clearTimeout(state.timer);
      state.timer = null;
    }
    state.lastPushAt = clock.now();
    await push(state);
  }
  async function dispose() {
    disposed = true;
    const failedFinals = /* @__PURE__ */ new Set();
    for (let safety = 0; safety < 10; safety++) {
      for (const state of sessions.values()) {
        if (state.timer) {
          scheduler.clearTimeout(state.timer);
          state.timer = null;
        }
      }
      const dirty = [...sessions.values()].filter(
        (state) => !state.active && currentRevision(state) > state.deliveredRevision
      );
      const finals = dirty.map((state) => {
        state.deliveredRevision = aggregator.revision(state.key);
        return push(state, { final: true }).then((delivered) => {
          if (!delivered) failedFinals.add(state);
          else failedFinals.delete(state);
        });
      });
      const pending = [...inFlight];
      if (!finals.length && !pending.length) break;
      await Promise.allSettled([...finals, ...pending]);
    }
    if (failedFinals.size) {
      await new Promise((resolve) => scheduler.setTimeout(resolve, FINAL_RETRY_PAUSE_MS));
      const retries = [...failedFinals].map((state) => push(state, { final: true }));
      await Promise.allSettled(retries);
    }
  }
  return { handle, flush, dispose };
}

// integrations/common/diff-lines.mjs
function countDiffLines(diffText) {
  if (typeof diffText !== "string") return { added: 0, deleted: 0 };
  let added = 0;
  let deleted = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("@@")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) deleted++;
  }
  return { added, deleted };
}

// integrations/opencode/plugin.js
function configFilePathCandidates(env = process.env, home = homedir()) {
  return [
    env.OPENCODE_CONFIG_DIR,
    join(home, ".config", "opencode"),
    join(home, ".opencode")
  ].filter(Boolean).map((root) => join(root, "agent-metrics.json"));
}
function normalizeUsage(tokens = {}) {
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cache?.read,
    cacheWrite: tokens.cache?.write
  };
}
var MetricsPlugin = async (input, options = {}) => {
  const config = resolveMetricsConfig({
    options,
    env: process.env,
    runtime: "opencode",
    defaults: { instance: hostname() },
    configFilePath: configFilePathCandidates()
  });
  const client = createMetricsPushClient({ config, tokenProvider: createTokenProvider(config) });
  function debug(message) {
    if (config.debug) console.error(`[agent-run-metrics] ${message}`);
  }
  const sessionMeta = /* @__PURE__ */ new Map();
  const pendingMeta = /* @__PURE__ */ new Map();
  const MAX_SESSION_META = 1e3;
  function rememberSessionMeta(sessionID, meta) {
    if (!sessionID || !meta) return;
    while (sessionMeta.size >= MAX_SESSION_META) {
      sessionMeta.delete(sessionMeta.keys().next().value);
    }
    sessionMeta.set(String(sessionID), meta);
  }
  function metaFromInfo(info) {
    if (!info || typeof info !== "object") return void 0;
    const meta = {};
    if (info.parentID) meta.parentSessionID = String(info.parentID);
    if (info.agent) meta.agentName = String(info.agent);
    return meta;
  }
  function observeSessionEvent(event) {
    const info = event?.properties?.info;
    if (!info || typeof info !== "object") return void 0;
    const id = info.id ?? info.sessionID;
    if (!id) return void 0;
    const meta = metaFromInfo(info);
    rememberSessionMeta(id, meta);
    return meta;
  }
  function metaFor(sessionID) {
    return sessionMeta.get(String(sessionID));
  }
  const host = input?.client;
  const canAskHost = Boolean(host?.session?.get);
  async function resolveSessionMeta(sessionID) {
    const key2 = String(sessionID);
    if (sessionMeta.has(key2)) return sessionMeta.get(key2);
    if (pendingMeta.has(key2)) return pendingMeta.get(key2);
    if (!canAskHost) return {};
    const promise = (async () => {
      try {
        const response = await host.session.get({ path: { id: key2 } });
        const info = response?.data ?? response;
        const meta = metaFromInfo(info);
        rememberSessionMeta(key2, meta);
        return meta;
      } catch {
        debug(`session metadata unavailable for ${key2}; the session is counted as main`);
        rememberSessionMeta(key2, {});
        return {};
      }
    })();
    pendingMeta.set(key2, promise);
    try {
      return await promise;
    } finally {
      pendingMeta.delete(key2);
    }
  }
  const metrics = createEventMetrics({
    config,
    client,
    aggregator: createSessionAggregator()
  });
  const key = input?.project?.id || input?.worktree || input?.directory;
  const directory = input?.worktree || input?.directory || key;
  const project = key ? { key, label: directory ? basename(directory) : key } : null;
  const pendingToolStarts = /* @__PURE__ */ new Map();
  const MAX_PENDING_TOOL_STARTS = 1e3;
  function rememberToolStart(callID, tool) {
    if (!callID) return;
    while (pendingToolStarts.size >= MAX_PENDING_TOOL_STARTS) {
      pendingToolStarts.delete(pendingToolStarts.keys().next().value);
    }
    pendingToolStarts.set(String(callID), { tool, startedAt: Date.now() });
  }
  function takeToolDuration(callID) {
    const entry = callID ? pendingToolStarts.get(String(callID)) : void 0;
    if (!entry) return void 0;
    pendingToolStarts.delete(String(callID));
    return Math.max(0, Date.now() - entry.startedAt);
  }
  return {
    "tool.execute.before": async (toolInput) => {
      rememberToolStart(toolInput?.callID, String(toolInput?.tool || "unknown"));
    },
    "tool.execute.after": async (toolInput, result) => {
      if (!toolInput?.sessionID) return;
      if (!project) return debug("event dropped: no project identity from the host");
      const sessionID = String(toolInput.sessionID);
      const tool = String(toolInput.tool || toolInput.toolName || "unknown");
      const skill = tool === "skill" ? toolInput.args?.name : void 0;
      const known = metaFor(sessionID);
      const meta = known ?? (canAskHost ? await resolveSessionMeta(sessionID) : {});
      metrics.handle({
        type: "tool.finished",
        sessionID,
        project,
        tool,
        ...skill ? { skill: String(skill) } : {},
        ...meta,
        durationMs: takeToolDuration(toolInput.callID),
        time: Date.now()
      });
      const diff = result?.metadata?.diff;
      if (typeof diff === "string") {
        const { added, deleted } = countDiffLines(diff);
        metrics.handle({
          type: "file.edited",
          sessionID,
          project,
          added,
          deleted,
          ...meta,
          time: Date.now()
        });
      }
    },
    event: async ({ event }) => {
      if (event?.type === "session.created" || event?.type === "session.updated") {
        observeSessionEvent(event);
        return;
      }
      if (event?.type === "session.idle") {
        const sessionID = event.properties?.sessionID;
        if (!sessionID || !project) {
          if (sessionID) debug("event dropped: no project identity from the host");
          return;
        }
        await metrics.flush({ project, sessionID: String(sessionID) });
        return;
      }
      if (event?.type === "permission.replied") {
        const sessionID = event.properties?.sessionID;
        if (!sessionID) return;
        if (!project) return debug("event dropped: no project identity from the host");
        const known2 = metaFor(sessionID);
        const meta2 = known2 ?? (canAskHost ? await resolveSessionMeta(sessionID) : {});
        metrics.handle({
          type: "permission.decided",
          sessionID: String(sessionID),
          project,
          decision: event.properties.response === "reject" ? "deny" : "allow",
          ...meta2,
          time: Date.now()
        });
        return;
      }
      if (event?.type !== "message.updated") return;
      const info = event.properties?.info || {};
      if (info.role !== "assistant" || !info.id || !info.sessionID) return;
      if (!project) return debug("event dropped: no project identity from the host");
      const known = metaFor(info.sessionID);
      const meta = known ?? (canAskHost ? await resolveSessionMeta(info.sessionID) : {});
      metrics.handle({
        type: "message.usage",
        sessionID: String(info.sessionID),
        messageID: String(info.id),
        project,
        ...meta,
        usage: normalizeUsage(info.tokens),
        time: Date.now()
      });
    },
    dispose: () => metrics.dispose()
  };
};

// integrations/opencode/embed.mjs
globalThis.__agentRunMetricsCore = { MetricsPlugin };
