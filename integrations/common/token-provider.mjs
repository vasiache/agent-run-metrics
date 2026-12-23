import { readFile as defaultReadFile } from "node:fs/promises";
import { readFileSync as defaultReadFileSync } from "node:fs";
import { homedir as defaultHomedir } from "node:os";
import { execFile as defaultExecFile } from "node:child_process";
import { promisify } from "node:util";

// "~/" at the start of a token file path resolves to the user home
// directory (node does not expand it; the home injection point stays a
// parameter so tests can pin the resolved path). Windows home is
// "C:\\Users\\<user>", so expansion is cross-platform.
function resolveTokenPath(path, homedir) {
  if (path.startsWith("~/")) return `${homedir()}/${path.slice(2)}`;
  return path;
}

export class TokenConfigurationError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = "TokenConfigurationError";
  }
}

// Grant store written by the platform's SSO login: a JSON file with an
// `access_token` and an `expires_at` in epoch seconds. Refresh runs slightly
// before expiry so a push never uses a token the gateway already rejects.
const EXPIRY_SKEW_SECONDS = 60;
const REFRESH_TIMEOUT_MS = 15000;

// Silent refresh through the command the deployment configures; the command
// line comes from the configuration as-is and may be an absolute path to a
// client tool's binary. It is split on whitespace only — quoted arguments are
// not supported. Returns the command's trimmed stdout on
// success or null; callers must not trust stdout as a token — the grant
// file is reread instead, so the credential never rounds-trips through
// logs or argv.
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

export function createTokenProvider({
  token,
  tokenFile,
  tokenStore,
  tokenRefreshCommand,
  readFile = defaultReadFile,
  readFileSync = defaultReadFileSync,
  homedir = defaultHomedir,
  now = () => Date.now() / 1000,
  refresh,
  execFile = defaultExecFile,
} = {}) {
  const direct = typeof token === "string" ? token.trim() : "";
  if (direct) return async () => direct;

  // The grant store and the command that refreshes it are configured as a
  // pair; half a pair is a misconfiguration, not a silent degradation.
  const hasStore = typeof tokenStore === "string" && tokenStore.trim() !== "";
  const hasCommand = refresh != null
    || (typeof tokenRefreshCommand === "string" && tokenRefreshCommand.trim() !== "");
  if (hasStore !== hasCommand) {
    throw new TokenConfigurationError(
      "the token store and the token refresh command must be configured together",
    );
  }
  const grantRefresh = refresh ?? (hasCommand ? defaultRefresh({ refreshCommand: tokenRefreshCommand, execFile }) : async () => null);

  if (!tokenFile && !tokenStore) return async () => null;

  // Precedence: explicit raw token file beats the grant store.
  if (tokenFile) {
    return async () => {
      let contents;
      try {
        contents = await readFile(resolveTokenPath(tokenFile, homedir), "utf8");
      } catch (error) {
        throw new TokenConfigurationError("configured token file could not be read", { cause: error });
      }
      const resolved = String(contents).trim();
      if (!resolved) throw new TokenConfigurationError("configured token file is empty");
      return resolved;
    };
  }

  const storePath = resolveTokenPath(tokenStore, homedir);

  // Grant store: read on every call so a re-login is picked up by the next
  // push. A missing or malformed grant is a silent null (standalone mode);
  // a stale grant gets exactly one silent refresh, then the file is reread.
  // The token value never appears in an error message or a thrown error.
  // The read is synchronous on purpose: the grant is a small file and a sync
  // read keeps a push free of threadpool I/O, so callers that await the push
  // see the fetch attempt within the same tick chain (throttled to one push
  // per 15s, so the blocking read is bounded and rare).
  const readFreshGrant = () => {
    let contents;
    try {
      contents = readFileSync(storePath, "utf8");
    } catch {
      return { token: null, stale: false };
    }
    const grant = parseGrant(contents);
    if (!grant) return { token: null, stale: false };
    if (grant.expiresAt > now() + EXPIRY_SKEW_SECONDS) return { token: grant.token, stale: false };
    return { token: null, stale: true };
  };

  // Synchronous in the fresh/missing paths on purpose: delivery pipelines
  // await the provider inside their own microtask chains, and extra awaits
  // here would move the fetch attempt past a caller's turn.
  return () => {
    const first = readFreshGrant();
    if (first.token) return first.token;
    if (!first.stale) return null;
    return (async () => {
      await grantRefresh();
      return readFreshGrant().token;
    })();
  };
}
