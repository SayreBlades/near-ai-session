import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** The Cloud Platform host that serves account, session, and balance calls. */
export const CLOUD_PLATFORM = "https://cloud-platform.near.ai";
/** Default access-token lifetime documented by Cloud Platform (60 minutes). */
const DEFAULT_ACCESS_TTL_MS = 60 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 120_000;
const LOCK_RETRY_MS = 100;
const FRESH_MARGIN_MS = 60_000;
const VERSION = "0.1.0";

export class SessionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SessionError";
    this.code = code;
  }
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/** Non-empty, header-safe literal string (never an env or command reference). */
export function usableSecret(value) {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  if (value.startsWith("!") || value.includes("$")) return undefined;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  return value;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Default session file path; NEAR_AI_SESSION_FILE overrides it. */
export function defaultSessionPath(env = process.env) {
  const override = nonEmptyString(env.NEAR_AI_SESSION_FILE);
  if (override !== undefined) return path.resolve(override);
  const configHome = nonEmptyString(env.XDG_CONFIG_HOME);
  const base = configHome ? path.resolve(configHome) : path.join(homedir(), ".config");
  return path.join(base, "near-ai", "session.json");
}

/** Read and parse the session file; throws SessionError with a code on failure. */
export async function readSession(sessionPath) {
  let text;
  try {
    text = await readFile(sessionPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new SessionError(`No NEAR AI session at ${sessionPath}. Run near-ai-session login first.`, "SESSION_MISSING");
    }
    throw new SessionError(`Could not read NEAR AI session ${sessionPath}: ${error?.message ?? error}`, "SESSION_UNREADABLE");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SessionError(`NEAR AI session file ${sessionPath} is not valid JSON.`, "SESSION_INVALID");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SessionError(`NEAR AI session file ${sessionPath} is not a JSON object.`, "SESSION_INVALID");
  }
  return parsed;
}

/** Atomically persist a session with owner-only permissions (0600). */
export async function writeSession(sessionPath, session) {
  await mkdir(path.dirname(sessionPath), { recursive: true, mode: 0o700 });
  const temporary = `${sessionPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, sessionPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function staleLock(lockDir, staleMs) {
  let owner = null;
  try {
    owner = JSON.parse(await readFile(path.join(lockDir, "owner.json"), "utf8"));
  } catch {
    owner = null;
  }
  let info;
  try {
    info = await stat(lockDir);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    return false;
  }
  if (Date.now() - info.mtimeMs > staleMs) return true;
  if (owner !== null) return !pidAlive(Number(owner.pid));
  // Lock directory exists without owner.json yet: give a brand-new writer time.
  return false;
}

/**
 * Cross-process mutual exclusion for one session file, built on atomic `mkdir`.
 * Only one holder rotates `rt_`; contenders wait for the holder to finish and
 * then re-read the fresh file inside their own critical section.
 */
export async function withSessionLock(sessionPath, fn, options = {}) {
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const lockDir = `${sessionPath}.lock`;
  await mkdir(path.dirname(sessionPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + lockTimeoutMs;

  while (true) {
    try {
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(
        path.join(lockDir, "owner.json"),
        JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
        { mode: 0o600 },
      );
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (await staleLock(lockDir, staleMs)) {
        // Move the stale directory aside atomically so a concurrent fresh
        // holder's new lock directory is never deleted in its place.
        const parked = `${lockDir}.stale-${randomUUID()}`;
        try {
          await rename(lockDir, parked);
          await rm(parked, { recursive: true, force: true });
          continue;
        } catch {
          // Another contender already reclaimed or renamed it; retry.
        }
      }
      if (Date.now() >= deadline) {
        throw new SessionError(`Timed out waiting for the NEAR AI session lock at ${lockDir}.`, "LOCK_TIMEOUT");
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  try {
    return await fn();
  } finally {
    await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Decode only the public `exp` timestamp claim of a JWT access token. */
export function accessTokenExpiryMs(session) {
  if (typeof session?.expiresAt === "string") {
    const parsed = Date.parse(session.expiresAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const token = session?.accessToken;
  if (typeof token === "string") {
    const parts = token.split(".");
    if (parts.length === 3) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (typeof payload?.exp === "number" && Number.isFinite(payload.exp)) {
          return payload.exp * 1000;
        }
      } catch {
        // Opaque or malformed token: fall back to probing it.
      }
    }
  }
  return undefined;
}

/** True when the stored access token is present and still fresh past a safety margin. */
export function isAccessTokenFresh(session, nowMs, marginMs = FRESH_MARGIN_MS) {
  const accessToken = usableSecret(session?.accessToken);
  if (accessToken === undefined) return false;
  const expiry = accessTokenExpiryMs(session);
  return expiry !== undefined && expiry > nowMs + marginMs;
}

/** Decode only the public `sid` session-id claim of a JWT access token. */
export function jwtSessionId(accessToken) {
  if (typeof accessToken !== "string") return undefined;
  const parts = accessToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.sid === "string" && payload.sid !== "" ? payload.sid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * NEAR AI binds refresh tokens to the exact `User-Agent` of the browser that
 * created the session: refreshing with any other `User-Agent` returns an
 * empty-body HTTP 401. Read the session's recorded `user_agent` back from
 * `GET /v1/users/me/refresh-tokens` (matched by JWT `sid`).
 */
export async function fetchSessionUserAgent({
  accessToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
}) {
  const bearer = usableSecret(accessToken);
  const sid = jwtSessionId(bearer);
  if (bearer === undefined || sid === undefined) return undefined;
  try {
    const result = await requestJson(fetchImpl, `${CLOUD_PLATFORM}/v1/users/me/refresh-tokens`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${bearer}`,
        "user-agent": `near-ai-session/${VERSION}`,
      },
    }, timeoutMs);
    if (result.status !== 200 || !Array.isArray(result.body)) return undefined;
    const row = result.body.find((item) => item !== null && typeof item === "object" && item.id === sid);
    return nonEmptyString(row?.user_agent);
  } catch {
    return undefined;
  }
}

async function requestJson(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      const timeoutError = new SessionError(
        error?.name === "AbortError"
          ? `NEAR AI did not answer within ${Math.round(timeoutMs / 1000)}s.`
          : `Could not reach NEAR AI: ${error?.message ?? error}`,
        "NETWORK",
      );
      throw timeoutError;
    }
    const text = await response.text();
    let body;
    if (text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function apiMessage(body) {
  if (body === null || typeof body !== "object") return "";
  if (typeof body.error?.message === "string") return body.error.message;
  if (typeof body.error === "string") return body.error;
  if (typeof body.message === "string") return body.message;
  return "";
}

function expiryFromAccessToken(accessToken, nowMs) {
  const fromJwt = accessTokenExpiryMs({ accessToken });
  return new Date(fromJwt ?? nowMs + DEFAULT_ACCESS_TTL_MS).toISOString();
}

/**
 * Perform one idempotent, locked refresh of a session's access token.
 *
 * Never exchanges `refreshToken` when `accessToken` is already fresh unless
 * `force` is set. Persists the rotated refresh token atomically before
 * returning. Never prints or returns tokens in error messages.
 */
export async function refreshSession(options = {}) {
  const env = options.env ?? process.env;
  const sessionPath = options.sessionPath ?? defaultSessionPath(env);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? 1_000;
  const force = options.force === true;
  if (typeof fetchImpl !== "function") {
    throw new SessionError("This Node.js runtime has no fetch.", "UNSUPPORTED");
  }

  return withSessionLock(sessionPath, async () => {
    const session = await readSession(sessionPath);
    const refreshToken = usableSecret(session.refreshToken);
    if (refreshToken === undefined || !refreshToken.startsWith("rt_")) {
      throw new SessionError(
        "NEAR AI session has no usable rt_ refresh token; run near-ai-session login.",
        "SESSION_INVALID",
      );
    }

    if (!force && isAccessTokenFresh(session, now())) {
      return { refreshed: false, session };
    }

    const userAgent =
      nonEmptyString(session.userAgent) ??
      (await fetchSessionUserAgent({ accessToken: session.accessToken, fetchImpl, timeoutMs }));

    const url = `${CLOUD_PLATFORM}/v1/users/me/access-tokens`;
    const init = {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${refreshToken}`,
        "user-agent": userAgent ?? `near-ai-session/${VERSION}`,
      },
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let result;
      try {
        result = await requestJson(fetchImpl, url, init, timeoutMs);
      } catch (error) {
        if (attempt === 0) {
          await sleep(retryDelayMs);
          continue;
        }
        throw error;
      }

      const accessToken = usableSecret(result.body?.access_token);
      if (result.status === 200 && accessToken !== undefined) {
        const replacement = nonEmptyString(result.body.refresh_token);
        const next = {
          ...session,
          ...(userAgent ? { userAgent } : {}),
          accessToken,
          refreshToken: replacement && usableSecret(replacement) ? replacement : refreshToken,
          refreshTokenExpiration:
            nonEmptyString(result.body.refresh_token_expiration) ?? session.refreshTokenExpiration,
          expiresAt: expiryFromAccessToken(accessToken, now()),
        };
        await writeSession(sessionPath, next);
        return { refreshed: true, session: next };
      }

      if (attempt === 0 && (result.status >= 500 || result.status === 200)) {
        await sleep(retryDelayMs);
        continue;
      }

      const detail = apiMessage(result.body);
      const note = detail !== "" ? `: ${detail}` : result.status === 401 ? " (invalid or revoked refresh token)" : "";
      throw new SessionError(
        result.status === 401
          ? `NEAR AI rejected the refresh token (HTTP 401${note}); run near-ai-session login.`
          : `NEAR AI token refresh failed (HTTP ${result.status}${note}); run near-ai-session refresh to retry.`,
        result.status === 401 ? "AUTH_REQUIRED" : "REFRESH_FAILED",
      );
    }
    throw new SessionError("NEAR AI token refresh did not complete.", "REFRESH_FAILED");
  });
}

/** List active organizations visible to a session access token. */
export async function listActiveOrganizations({ accessToken, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS }) {
  const bearer = usableSecret(accessToken);
  if (bearer === undefined) throw new SessionError("No usable access token to list organizations.", "SESSION_INVALID");
  const result = await requestJson(fetchImpl, `${CLOUD_PLATFORM}/v1/organizations`, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${bearer}`,
      "user-agent": `near-ai-session/${VERSION}`,
    },
  }, timeoutMs);
  if (result.status !== 200) {
    throw new SessionError(`NEAR AI organizations could not be read (HTTP ${result.status}).`, "ORGANIZATIONS_FAILED");
  }
  const list = Array.isArray(result.body?.organizations) ? result.body.organizations : [];
  return list.filter(
    (org) => org !== null && typeof org === "object" && typeof org.id === "string" && org.is_active !== false,
  );
}

/** Read an organization's prepaid balance with a session access token. */
export async function readBalance({ organizationId, accessToken, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS }) {
  const bearer = usableSecret(accessToken);
  const org = nonEmptyString(organizationId);
  if (bearer === undefined || org === undefined) {
    throw new SessionError("Balance read needs both an access token and an organizationId.", "SESSION_INVALID");
  }
  const result = await requestJson(
    fetchImpl,
    `${CLOUD_PLATFORM}/v1/organizations/${encodeURIComponent(org)}/usage/balance`,
    {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${bearer}`,
        "user-agent": `near-ai-session/${VERSION}`,
      },
    },
    timeoutMs,
  );
  return result;
}

/** Normalize browser callback JSON or stored session fields into camelCase tokens. */
export function tokensFromJson(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SessionError("Pasted sign-in JSON must be a JSON object.", "SESSION_INVALID");
  }
  const accessToken = value.access_token ?? value.accessToken;
  const refreshToken = value.refresh_token ?? value.refreshToken;
  const access = usableSecret(accessToken);
  const refresh = usableSecret(refreshToken);
  if (access === undefined || refresh === undefined || !refresh.startsWith("rt_")) {
    throw new SessionError("Sign-in JSON must contain a valid access_token and an rt_ refresh_token.", "SESSION_INVALID");
  }
  return {
    accessToken: access,
    refreshToken: refresh,
    refreshTokenExpiration:
      nonEmptyString(value.refresh_token_expiration) ?? nonEmptyString(value.refreshTokenExpiration),
  };
}

/**
 * Persist a fresh sign-in under the session lock, prove one locked token
 * rotation, and verify a live balance read. Returns non-secret details only.
 */
export async function establishSession(options) {
  const env = options.env ?? process.env;
  const sessionPath = options.sessionPath ?? defaultSessionPath(env);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const tokens = tokensFromJson(options.credentials);

  const orgs = await listActiveOrganizations({ accessToken: tokens.accessToken, fetchImpl });
  let organizationId = nonEmptyString(options.organizationId);
  if (organizationId !== undefined) {
    if (!orgs.some((org) => org.id === organizationId)) {
      throw new SessionError(`This account is not a member of organization ${organizationId}.`, "SESSION_INVALID");
    }
  } else if (orgs.length === 1) {
    organizationId = orgs[0].id;
  } else if (orgs.length === 0) {
    throw new SessionError("This NEAR AI account belongs to no active organization.", "SESSION_INVALID");
  } else {
    const choices = orgs.map((org) => `${org.name ?? "unnamed"} (${org.id})`).join(", ");
    throw new SessionError(`Account belongs to several organizations (${choices}); pass --org <id>.`, "ORG_REQUIRED");
  }

  const userAgent = await fetchSessionUserAgent({ accessToken: tokens.accessToken, fetchImpl });

  await withSessionLock(sessionPath, async () => {
    await writeSession(sessionPath, {
      organizationId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      ...(tokens.refreshTokenExpiration ? { refreshTokenExpiration: tokens.refreshTokenExpiration } : {}),
      expiresAt: expiryFromAccessToken(tokens.accessToken, Date.now()),
      ...(userAgent ? { userAgent } : {}),
    });
  });

  const rotated = await refreshSession({ sessionPath, fetchImpl, force: true });
  const balance = await readBalance({
    organizationId: rotated.session.organizationId ?? organizationId,
    accessToken: rotated.session.accessToken,
    fetchImpl,
  });
  if (balance.status !== 200 || typeof balance.body?.remaining !== "number") {
    throw new SessionError(
      `Session saved and tokens rotated, but balance check failed (HTTP ${balance.status}).`,
      "REFRESH_FAILED",
    );
  }

  return {
    sessionPath,
    organizationId: rotated.session.organizationId ?? organizationId,
    remainingNanoUsd: balance.body.remaining,
    remainingUsd: balance.body.remaining / 1_000_000_000,
    refreshTokenExpiration: rotated.session.refreshTokenExpiration,
  };
}
