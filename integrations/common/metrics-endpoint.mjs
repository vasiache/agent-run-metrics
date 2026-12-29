import os from "node:os";

export function buildMetricsPushUrl({ endpoint, job, instance, labels = {} }) {
  if (!endpoint) return null;
  const base = String(endpoint);
  const suffix = Object.entries(labels)
    .map(([key, value]) => `/${encodeURIComponent(key)}/${encodeURIComponent(value)}`)
    .join("");
  return `${base.replace(/\/+$/, "")}/metrics/job/${encodeURIComponent(job)}/instance/${encodeURIComponent(instance || os.hostname())}${suffix}`;
}

// Client-side body guard: a session that met thousands of distinct tool/skill
// values would otherwise grow the push body without bound (the receive side
// only caps it at the ingress). Truncation is deterministic: the same body
// always truncates to the same bytes. Singleton gauges (context, run
// duration, per-session summaries) always survive; sample lines keep their
// original order until the series or byte budget runs out; a family that
// loses all samples loses its TYPE line.
export const MAX_SERIES_PER_BODY = 1000;
export const MAX_BODY_BYTES = 1_000_000;
const ALWAYS_KEEP_SAMPLE = /^agent_(context_max_tokens|run_duration_seconds|session_[a-z_]+)\{/;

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
  // the gauges the dashboard reads always survive
  for (let gi = 0; gi < groups.length; gi++) {
    for (const sample of groups[gi].samples) {
      if (ALWAYS_KEEP_SAMPLE.test(sample)) charge(gi, sample);
    }
  }
  // everything else keeps its original order until the budget runs out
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
    for (const sample of kept[gi]) { lines.push(sample); emitted += 1; }
  }
  return { body: lines.join("\n") + "\n", truncated: true, kept: emitted };
}

export function createMetricsPushClient({
  config,
  tokenProvider = async () => null,
  fetchImpl = fetch,
  timeoutMs = 5000,
  logger = console.error,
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
          labels,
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
          signal: AbortSignal.timeout(timeoutMs),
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
    },
  };
}
