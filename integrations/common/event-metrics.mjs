// Revision-based delivery over the session aggregator: one active HTTP
// request per session, exactly one trailing request when the rendered
// revision went stale, a 15s throttle with a single trailing timer, and an
// idle flush that bypasses the throttle only for dirty sessions. dispose()
// quiesces: timers cancelled, every dirty session gets one final attempt
// (failed finals get exactly one bounded retry), and no timer or network
// work survives an awaited dispose.
//
// Process-wide circuit breaker: a sliding window caps the number of push
// starts per minute no matter how many sessions or trailing requests queue
// up, and a series of consecutive failures opens an escalating pause before
// the next start. Skipped pushes are deferred, not dropped: the data stays
// dirty and the next event, idle flush, or dispose retries it.

import { sessionKey } from "./session-aggregator.mjs";
import { renderPrometheus } from "./prometheus.mjs";

const THROTTLE_MS = 15000;
const MAX_PUSHES_PER_MINUTE = 60;
const FAILURE_PAUSE_BASE_MS = 1000;
const MAX_FAILURE_PAUSE_MS = 60000;
const FINAL_RETRY_PAUSE_MS = 1000;

const defaultScheduler = {
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle.unref?.(); // a pending trailing push must not keep a CLI alive
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle);
  },
};

export function createEventMetrics({
  config,
  client,
  aggregator,
  clock = { now: () => Date.now() },
  scheduler = defaultScheduler,
  maxSessions = 1000,
} = {}) {
  const sessions = new Map(); // sessionKey -> { project, sessionID, projectLabel, active, renderedRevision, deliveredRevision, lastPushAt, timer }
  const inFlight = new Set();
  let disposed = false;

  // circuit breaker state, process-wide
  const startWindow = []; // push start times inside the sliding minute
  let consecutiveFailures = 0;
  let nextAdmitAt = 0;

  function failurePauseMs() {
    if (consecutiveFailures < 2) return 0;
    return Math.min(FAILURE_PAUSE_BASE_MS * 2 ** (consecutiveFailures - 2), MAX_FAILURE_PAUSE_MS);
  }

  function admit(now, { final = false } = {}) {
    while (startWindow.length && startWindow[0] <= now - 60_000) startWindow.shift();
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
        lastPushAt: -THROTTLE_MS, // first delivery is never throttled
        timer: null,
      };
      sessions.set(key, state);
      evictDeliveryState();
    }
    // LRU touch
    sessions.delete(key);
    sessions.set(key, state);
    return state;
  }

  function evictDeliveryState() {
    if (sessions.size <= maxSessions) return;
    for (const [key, state] of sessions) {
      if (sessions.size <= maxSessions) break;
      if (state.active || state.timer) continue; // never drop live delivery work
      sessions.delete(key);
    }
  }

  // aggregator eviction restarts a session's revisions; a value comparison
  // alone cannot detect it (new epoch revisions collide with delivered ones),
  // so resync on the aggregator's eviction epoch
  function currentRevision(state) {
    const epoch = aggregator.generation ? aggregator.generation() : 0;
    if (epoch !== state.epoch) {
      state.epoch = epoch;
      state.deliveredRevision = 0;
    }
    return aggregator.revision(state.key);
  }

  async function push(state, { final = false } = {}) {
    if (state.active || (disposed && !final)) return false;
    if (!admit(clock.now(), { final })) return false; // deferred, stays dirty
    state.active = true; // synchronous guard, set before any await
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
          parent_session: snapshot.parentSessionID || state.sessionID,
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
          subagent: snapshot.parentSessionID
            ? { agent: snapshot.agentName || "unknown" }
            : undefined,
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
      // one trailing request when the rendered revision went stale mid-flight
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
    if (state.active) return; // trailing delivery covers the newer revision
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
    const failedFinals = new Set();
    for (let safety = 0; safety < 10; safety++) {
      for (const state of sessions.values()) {
        if (state.timer) {
          scheduler.clearTimeout(state.timer);
          state.timer = null;
        }
      }
      const dirty = [...sessions.values()].filter(
        (state) => !state.active && currentRevision(state) > state.deliveredRevision,
      );
      const finals = dirty.map((state) => {
        // one failed final attempt is retried exactly once, below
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
      // one bounded retry after a short pause; never more
      await new Promise((resolve) => scheduler.setTimeout(resolve, FINAL_RETRY_PAUSE_MS));
      const retries = [...failedFinals].map((state) => push(state, { final: true }));
      await Promise.allSettled(retries);
    }
  }

  return { handle, flush, dispose };
}
