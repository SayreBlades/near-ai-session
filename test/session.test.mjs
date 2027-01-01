import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { rm } from "node:fs/promises";

import {
  establishSession,
  isAccessTokenFresh,
  readSession,
  refreshSession,
  writeSession,
} from "../src/session.js";
import { runCli } from "../src/cli.js";

function jwt(expSeconds, marker = "tok", sid = "sid-fixture-1") {
  const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ exp: Math.floor(expSeconds), marker, sid })).toString("base64url");
  return `${h}.${p}.${marker}`;
}

async function tempSessionPath(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "near-ai-session-test-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return path.join(dir, "session.json");
}

function jsonResponse(body, status = 200) {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureIo(stdinText) {
  let out = "";
  let err = "";
  return {
    io: {
      stdin: stdinText !== undefined ? Readable.from([stdinText]) : { isTTY: false },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

test("isAccessTokenFresh requires literal token and unexpired exp past margin", () => {
  const now = Date.parse("2027-01-01T00:00:00Z");
  const token = jwt(now / 1000 + 3600);
  assert.equal(isAccessTokenFresh({ accessToken: token }, now), true);
  assert.equal(isAccessTokenFresh({ accessToken: jwt(now / 1000 + 30) }, now), false);
  assert.equal(isAccessTokenFresh({ accessToken: "$NEAR_TOKEN" }, now), false);
  assert.equal(isAccessTokenFresh({}, now), false);
});

test("refresh skips the network when access token is still fresh", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  const session = {
    organizationId: "org-1",
    accessToken: jwt(now / 1000 + 3600, "fresh"),
    refreshToken: "rt_fresh_keep",
    refreshTokenExpiration: "2027-01-10T00:00:00Z",
  };
  await writeSession(sessionPath, session);

  let calls = 0;
  const result = await refreshSession({
    sessionPath,
    now: () => now,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({});
    },
  });

  assert.equal(result.refreshed, false);
  assert.equal(calls, 0);
  assert.deepEqual(await readSession(sessionPath), session);
});

test("refresh exchanges an expired token, persists rotated rt_ atomically at 0600, and never prints secrets", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    userAgent: "FixtureBrowserUA/1.0",
    organizationId: "org-1",
    accessToken: jwt(now / 1000 - 10, "old"),
    refreshToken: "rt_old_single_use",
    refreshTokenExpiration: "2027-01-10T00:00:00Z",
  });
  await chmod(sessionPath, 0o600);

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization, method: init.method });
    return jsonResponse({
      access_token: jwt(now / 1000 + 3600, "rotated"),
      refresh_token: "rt_new_rotated",
      refresh_token_expiration: "2027-01-17T00:00:00Z",
    });
  };

  const cap = captureIo();
  const code = await runCli(["refresh", "--file", sessionPath], { io: cap.io, fetchImpl });

  assert.equal(code, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "https://cloud-platform.near.ai/v1/users/me/access-tokens");
  assert.equal(seen[0].auth, "Bearer rt_old_single_use");

  const saved = await readSession(sessionPath);
  assert.equal(saved.refreshToken, "rt_new_rotated");
  assert.equal(saved.organizationId, "org-1");
  assert.equal(saved.expiresAt, new Date(Math.floor(now / 1000 + 3600) * 1000).toISOString());
  assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);

  const printed = cap.out + cap.err;
  assert.ok(!printed.includes("rt_old_single_use"));
  assert.ok(!printed.includes("rt_new_rotated"));
  assert.ok(!printed.includes(jwt(now / 1000 + 3600, "rotated")));
});

test("five concurrent refreshes perform only one HTTP exchange against a strict single-use server", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    userAgent: "FixtureBrowserUA/1.0",
    organizationId: "org-1",
    accessToken: jwt(now / 1000 - 10, "expired"),
    refreshToken: "rt_0",
    refreshTokenExpiration: "2027-01-10T00:00:00Z",
  });

  // Strict server: no idempotency window. Sending a spent rt_ returns 401.
  let currentRt = "rt_0";
  let exchanges = 0;
  const fetchImpl = async (_url, init) => {
    const bearer = init.headers.authorization.slice("Bearer ".length);
    if (bearer !== currentRt) {
      return new Response("", { status: 401 });
    }
    exchanges += 1;
    const mine = `rt_${exchanges}`;
    currentRt = mine;
    // Hold the network response open so concurrent callers overlap in flight.
    await new Promise((resolve) => setTimeout(resolve, 40));
    return jsonResponse({
      access_token: jwt(now / 1000 + 3600, `rotated-${exchanges}`),
      refresh_token: mine,
      refresh_token_expiration: "2027-01-17T00:00:00Z",
    });
  };

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      refreshSession({ sessionPath, fetchImpl, now: () => now }),
    ),
  );

  assert.equal(exchanges, 1, "expected exactly one refresh exchange across 5 concurrent callers");
  assert.equal(results.filter((r) => r.refreshed).length, 1);
  const saved = await readSession(sessionPath);
  assert.equal(saved.refreshToken, "rt_1");
});

test("stale lock left by a dead process is reclaimed atomically", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    userAgent: "FixtureBrowserUA/1.0",
    accessToken: jwt(now / 1000 - 10, "old"),
    refreshToken: "rt_before_stale_lock",
  });

  const child = spawnSync(process.execPath, ["-e", ""]);
  const deadPid = child.pid;
  const lockDir = `${sessionPath}.lock`;
  await writeSession(`${lockDir}/owner.json`, { pid: deadPid, createdAt: new Date(Date.now() - 60_000).toISOString() });

  let calls = 0;
  const result = await refreshSession({
    sessionPath,
    now: () => now,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({
        access_token: jwt(now / 1000 + 3600, "after-lock"),
        refresh_token: "rt_after_stale_lock",
        refresh_token_expiration: "2027-01-17T00:00:00Z",
      });
    },
  });

  assert.equal(result.refreshed, true);
  assert.equal(calls, 1);
  const after = await stat(lockDir).catch(() => undefined);
  assert.equal(after, undefined, "lock directory must be removed after run");
});

test("empty-body 401 is never retried and leaves the file unchanged", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    userAgent: "FixtureBrowserUA/1.0",
    accessToken: jwt(now / 1000 - 10, "old"),
    refreshToken: "rt_dead_refresh",
  });

  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("", { status: 401 });
  };

  const cap = captureIo();
  const code = await runCli(["refresh", "--file", sessionPath], { io: cap.io, fetchImpl });
  assert.equal(code, 2);
  assert.equal(calls, 1, "4xx must never be retried");
  assert.match(cap.err, /near-ai-session login/);
  assert.equal((await readSession(sessionPath)).refreshToken, "rt_dead_refresh");
});

test("transient 500 is retried once inside the idempotency window", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    userAgent: "FixtureBrowserUA/1.0",
    accessToken: jwt(now / 1000 - 10, "old"),
    refreshToken: "rt_transient",
  });

  let calls = 0;
  const result = await refreshSession({
    sessionPath,
    now: () => now,
    retryDelayMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response("", { status: 500 });
      return jsonResponse({
        access_token: jwt(now / 1000 + 3600, "recovered"),
        refresh_token: "rt_recovered",
        refresh_token_expiration: "2027-01-17T00:00:00Z",
      });
    },
  });

  assert.equal(result.refreshed, true);
  assert.equal(calls, 2);
  assert.equal((await readSession(sessionPath)).refreshToken, "rt_recovered");
});

test("login --from-stdin saves session, proves rotation, and verifies balance without printing tokens", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  const input = JSON.stringify({
    access_token: jwt(now / 1000 + 3600, "browser-at"),
    refresh_token: "rt_browser_initial",
    refresh_token_expiration: "2027-01-07T00:00:00Z",
  });

  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", ua: init.headers?.["user-agent"] });
    if (String(url).endsWith("/v1/users/me/refresh-tokens")) {
      return jsonResponse([{ id: "sid-fixture-1", user_agent: "TabletSafari/26.1" }]);
    }
    if (String(url).endsWith("/v1/organizations")) {
      return jsonResponse({ organizations: [{ id: "org-near-1", name: "Sayre Org", is_active: true }] });
    }
    if (String(url).endsWith("/v1/users/me/access-tokens")) {
      return jsonResponse({
        access_token: jwt(now / 1000 + 3600, "verified-at"),
        refresh_token: "rt_verified_rotated",
        refresh_token_expiration: "2027-01-07T03:00:00Z",
      });
    }
    if (String(url).endsWith("/v1/organizations/org-near-1/usage/balance")) {
      return jsonResponse({ organization_id: "org-near-1", remaining: 9745033776 });
    }
    return new Response("", { status: 404 });
  };

  const cap = captureIo(input);
  const code = await runCli(
    ["login", "--from-stdin", "--file", sessionPath],
    { io: cap.io, fetchImpl },
  );

  assert.equal(code, 0, cap.err);
  assert.equal(calls.length, 4);
  const saved = await readSession(sessionPath);
  assert.equal(saved.organizationId, "org-near-1");
  assert.equal(saved.refreshToken, "rt_verified_rotated");
  assert.equal(saved.userAgent, "TabletSafari/26.1");
  const refreshCall = calls.find((c) => c.url.endsWith("/v1/users/me/access-tokens"));
  assert.equal(refreshCall.ua, "TabletSafari/26.1");
  assert.match(cap.out, /\$9\.75 remaining/);

  const all = cap.out + cap.err;
  assert.ok(!all.includes("rt_browser_initial"));
  assert.ok(!all.includes("rt_verified_rotated"));
  assert.ok(!all.includes("browser-at"));
});

test("login refuses to guess between multiple organizations when non-interactive", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeFile(path.join(path.dirname(sessionPath), "marker"), "keep");
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/v1/organizations")) {
      return jsonResponse({
        organizations: [
          { id: "org-a", name: "A", is_active: true },
          { id: "org-b", name: "B", is_active: true },
        ],
      });
    }
    return new Response("", { status: 500 });
  };

  await assert.rejects(
    establishSession({
      credentials: {
        access_token: jwt(now / 1000 + 3600, "multi"),
        refresh_token: "rt_multi",
      },
      sessionPath,
      fetchImpl,
    }),
    /--org <id>/,
  );
  await assert.rejects(readFile(sessionPath, "utf8"));
});

test("withSessionLock serializes across real OS processes", async (t) => {
  const { spawn } = await import("node:child_process");
  const sessionPath = await tempSessionPath(t);
  const counterFile = `${sessionPath}.counter.json`;
  await writeFile(counterFile, "0");

  const moduleUrl = new URL("../src/session.js", import.meta.url).href;
  const snippet = `
    import { withSessionLock } from ${JSON.stringify(moduleUrl)};
    import { readFileSync, writeFileSync } from "node:fs";
    const sessionPath = ${JSON.stringify(sessionPath)};
    const counterFile = ${JSON.stringify(counterFile)};
    await withSessionLock(sessionPath, async () => {
      const n = Number(readFileSync(counterFile, "utf8"));
      await new Promise((r) => setTimeout(r, 30));
      writeFileSync(counterFile, String(n + 1));
    }, { lockTimeoutMs: 15000 });
  `;

  await Promise.all(
    Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", snippet], { stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr.on("data", (c) => { err += c; });
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exit ${code}: ${err}`))));
    })),
  );

  assert.equal(await readFile(counterFile, "utf8"), "4");
});

test("refresh sends the session's stored userAgent verbatim", async (t) => {
  const sessionPath = await tempSessionPath(t);
  const now = Date.now();
  await writeSession(sessionPath, {
    accessToken: jwt(now / 1000 - 10, "old"),
    refreshToken: "rt_with_ua_binding",
    userAgent: "ExactBrowserUA/1.2.3 (Macintosh)",
  });
  const seenUa = [];
  await refreshSession({
    sessionPath,
    now: () => now,
    fetchImpl: async (_url, init) => {
      seenUa.push(init.headers["user-agent"]);
      return jsonResponse({
        access_token: jwt(now / 1000 + 3600, "next"),
        refresh_token: "rt_with_ua_binding_2",
        refresh_token_expiration: "2027-01-17T00:00:00Z",
      });
    },
  });
  assert.deepEqual(seenUa, ["ExactBrowserUA/1.2.3 (Macintosh)"]);
  assert.equal((await readSession(sessionPath)).userAgent, "ExactBrowserUA/1.2.3 (Macintosh)");
});
