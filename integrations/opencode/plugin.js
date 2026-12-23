// agent-run-metrics — OpenCode V1 adapter.
//
// Thin integration for OpenCode 1.x (1.18.x distributions and stable 1.19.x):
// normalizes host events and delegates configuration, aggregation, throttled
// delivery, and disposal to the vendor-neutral common core. All behavior
// lives in integrations/common; this file only maps event shapes.
//
// Configure with plugin options (see opencode.json "plugin" tuples) or the
// AGENT_METRICS_* environment variables; explicit options win. Without an
// endpoint the plugin stays enabled but performs no I/O.
//
//   endpoint / AGENT_METRICS_ENDPOINTS     Push URL, used as given; hosted
//                                          gateways use https://metrics.<domain>/push
//                                          with no tenant in the address (the gateway
//                                          resolves the tenant from the user's JWT)
//   token / AGENT_METRICS_TOKEN            bearer token
//   tokenFile / AGENT_METRICS_TOKEN_FILE   raw token file, reread per push
//   tokenStore / AGENT_METRICS_TOKEN_STORE grant store (JSON with
//                                          access_token/expires_at), used when no
//                                          explicit token is set, refreshed silently
//                                          when stale; configured together with
//                                          AGENT_METRICS_TOKEN_REFRESH_COMMAND
//   job, runtime, instance, labels, debug  see integrations/common/config.mjs

import { basename, join } from "node:path";
import { homedir, hostname } from "node:os";

import { resolveMetricsConfig } from "../common/config.mjs";
import { createTokenProvider } from "../common/token-provider.mjs";
import { createMetricsPushClient } from "../common/metrics-endpoint.mjs";
import { createSessionAggregator } from "../common/session-aggregator.mjs";
import { createEventMetrics } from "../common/event-metrics.mjs";
import { countDiffLines } from "../common/diff-lines.mjs";

// npm-installed plugins receive no options, so the host's configuration root
// is where the deployment delivers agent-metrics.json. Candidates: the root
// the agent exports (Desktop), then the standard OpenCode config locations.
export function configFilePathCandidates(env = process.env, home = homedir()) {
  return [
    env.OPENCODE_CONFIG_DIR,
    join(home, ".config", "opencode"),
    join(home, ".opencode"),
  ]
    .filter(Boolean)
    .map((root) => join(root, "agent-metrics.json"));
}

function normalizeUsage(tokens = {}) {
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cache?.read,
    cacheWrite: tokens.cache?.write,
  };
}

export const MetricsPlugin = async (input, options = {}) => {
  const config = resolveMetricsConfig({
    options,
    env: process.env,
    runtime: "opencode",
    defaults: { instance: hostname() },
    configFilePath: configFilePathCandidates(),
  });
  const client = createMetricsPushClient({ config, tokenProvider: createTokenProvider(config) });

  // Declared before every use: the session lookup below reports its own
  // failures through it.
  function debug(message) {
    if (config.debug) console.error(`[agent-run-metrics] ${message}`);
  }

  // Session identity: a subagent runs in its own session, so the host has to
  // say which session owns it and which agent it is. The host publishes that
  // with the session; the map answers without a host call. A session created
  // before the plugin started is resolved through the host API once.
  const sessionMeta = new Map(); // sessionID -> { parentSessionID?, agentName? }
  const pendingMeta = new Map(); // sessionID -> Promise
  const MAX_SESSION_META = 1000;

  function rememberSessionMeta(sessionID, meta) {
    if (!sessionID || !meta) return;
    while (sessionMeta.size >= MAX_SESSION_META) {
      sessionMeta.delete(sessionMeta.keys().next().value);
    }
    sessionMeta.set(String(sessionID), meta);
  }

  function metaFromInfo(info) {
    if (!info || typeof info !== "object") return undefined;
    const meta = {};
    if (info.parentID) meta.parentSessionID = String(info.parentID);
    if (info.agent) meta.agentName = String(info.agent);
    return meta;
  }

  // Bus events carry the session record: id, parentID and agent.
  function observeSessionEvent(event) {
    const info = event?.properties?.info;
    if (!info || typeof info !== "object") return undefined;
    const id = info.id ?? info.sessionID;
    if (!id) return undefined;
    const meta = metaFromInfo(info);
    rememberSessionMeta(id, meta);
    return meta;
  }

  function metaFor(sessionID) {
    return sessionMeta.get(String(sessionID));
  }

  // A session created before the plugin started is unknown here. The host
  // can answer once; the answer is cached, including "no parent".
  const host = input?.client;
  const canAskHost = Boolean(host?.session?.get);

  async function resolveSessionMeta(sessionID) {
    const key = String(sessionID);
    if (sessionMeta.has(key)) return sessionMeta.get(key);
    if (pendingMeta.has(key)) return pendingMeta.get(key);
    if (!canAskHost) return {};
    const promise = (async () => {
      try {
        const response = await host.session.get({ path: { id: key } });
        const info = response?.data ?? response;
        const meta = metaFromInfo(info);
        rememberSessionMeta(key, meta);
        return meta;
      } catch {
        // The host is gone or the session is unknown: without the parent the
        // session is counted as a main one. Say so, the degradation is
        // otherwise silent. The failed answer stays cached, so the host is
        // not asked again and the message appears once per session.
        debug(`session metadata unavailable for ${key}; the session is counted as main`);
        rememberSessionMeta(key, {});
        return {};
      }
    })();
    pendingMeta.set(key, promise);
    try {
      return await promise;
    } finally {
      pendingMeta.delete(key);
    }
  }

  const metrics = createEventMetrics({
    config,
    client,
    aggregator: createSessionAggregator(),
  });

  const key = input?.project?.id || input?.worktree || input?.directory;
  const directory = input?.worktree || input?.directory || key;
  const project = key
    ? { key, label: directory ? basename(directory) : key }
    : null;

  // tool.execute.before -> after pairing by callID for wall-clock durations;
  // bounded so an abandoned call id cannot grow the map without limit
  const pendingToolStarts = new Map();
  const MAX_PENDING_TOOL_STARTS = 1000;

  function rememberToolStart(callID, tool) {
    if (!callID) return;
    while (pendingToolStarts.size >= MAX_PENDING_TOOL_STARTS) {
      pendingToolStarts.delete(pendingToolStarts.keys().next().value);
    }
    pendingToolStarts.set(String(callID), { tool, startedAt: Date.now() });
  }

  function takeToolDuration(callID) {
    const entry = callID ? pendingToolStarts.get(String(callID)) : undefined;
    if (!entry) return undefined;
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
      // a skill call is a tool call too, but the dashboard counts skills by
      // name, and only the tool arguments carry it
      const skill = tool === "skill" ? toolInput.args?.name : undefined;
      // known sessions answer without waiting; only a session the host can
      // still describe is asked, and the answer is cached
      const known = metaFor(sessionID);
      const meta = known ?? (canAskHost ? await resolveSessionMeta(sessionID) : {});
      metrics.handle({
        type: "tool.finished",
        sessionID,
        project,
        tool,
        ...(skill ? { skill: String(skill) } : {}),
        ...meta,
        durationMs: takeToolDuration(toolInput.callID),
        time: Date.now(),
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
          time: Date.now(),
        });
      }
    },
    event: async ({ event }) => {
      if (event?.type === "session.created" || event?.type === "session.updated") {
        observeSessionEvent(event);
        return;
      }
      if (event?.type === "session.idle") {
        const sessionID = event.properties?.sessionID; // direct property, not info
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
        const known = metaFor(sessionID);
        const meta = known ?? (canAskHost ? await resolveSessionMeta(sessionID) : {});
        metrics.handle({
          type: "permission.decided",
          sessionID: String(sessionID),
          project,
          decision: event.properties.response === "reject" ? "deny" : "allow",
          ...meta,
          time: Date.now(),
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
        time: Date.now(),
      });
    },
    dispose: () => metrics.dispose(),
  };
};
