import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";

import {
  CLOUD_PLATFORM,
  SessionError,
  accessTokenExpiryMs,
  defaultSessionPath,
  establishSession,
  readSession,
  refreshSession,
} from "./session.js";

const HELP = `Usage: near-ai-session <command> [options]

Commands:
  login      Sign in to NEAR AI Cloud Platform and create the session file
  refresh    Renew access_token via the single-owner lock when expired (or --force)
  status     Print non-secret session expiry metadata

Options for login:
  --provider github|google  OAuth provider (default: github)
  --org <uuid>              Organization id when the account has several
  --no-open                 Print the sign-in URL instead of opening a browser
  --from-stdin              Read sign-in JSON from stdin (non-interactive)
  --from-file <path>        Read sign-in JSON from a file

Options for refresh:
  --force                   Exchange even if access_token is still fresh

Common options:
  --file <path>             Session file path (default: ~/.config/near-ai/session.json)
  --help, -h                Show this help
`;

function parseArgs(argv) {
  const [first, ...rest] = argv;
  const command = first === "--help" || first === "-h" ? "help" : first;
  const options = { command, provider: "github", noOpen: false, fromStdin: false, force: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--provider") options.provider = rest[++i];
    else if (arg === "--org") options.organizationId = rest[++i];
    else if (arg === "--no-open") options.noOpen = true;
    else if (arg === "--from-stdin") options.fromStdin = true;
    else if (arg === "--from-file") options.fileInput = rest[++i];
    else if (arg === "--force") options.force = true;
    else if (arg === "--file") options.sessionPath = rest[++i];
    else throw new SessionError(`Unknown argument: ${arg}\n\n${HELP}`, "USAGE");
  }
  if (options.provider !== "github" && options.provider !== "google") {
    throw new SessionError("--provider must be github or google.", "USAGE");
  }
  return options;
}

function openBrowser(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The printed URL remains usable.
  }
}

async function readAllStdin(stdin) {
  let text = "";
  for await (const chunk of stdin) text += chunk;
  return text;
}

function readPastedJson(rl, input, prompt) {
  return new Promise((resolve, reject) => {
    let text = "";
    const onLine = (line) => {
      text += `${line}\n`;
      try {
        const parsed = JSON.parse(text);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          cleanup();
          resolve(parsed);
        }
      } catch {
        // Keep collecting lines until a JSON object closes.
      }
    };
    const onClose = () => {
      cleanup();
      reject(new SessionError("No sign-in JSON was pasted.", "SESSION_INVALID"));
    };
    function cleanup() {
      input.removeListener("close", onClose);
      rl.off("line", onLine);
    }
    input.on("close", onClose);
    rl.on("line", onLine);
    process.stdout.write(prompt);
  });
}

async function runLogin(options, deps) {
  const io = deps.io;
  const sessionPath = options.sessionPath;
  let credentialsJson;

  if (options.fileInput) {
    credentialsJson = JSON.parse(await readFile(options.fileInput, "utf8"));
  } else if (options.fromStdin || !io.stdin.isTTY) {
    credentialsJson = JSON.parse(await readAllStdin(io.stdin));
  } else {
    const url = `${CLOUD_PLATFORM}/v1/auth/${options.provider}`;
    io.stdout(`Sign-in URL:\n  ${url}\n`);
    io.stdout("Open it in a browser you can close right after copying the JSON.\n");
    if (!options.noOpen) openBrowser(url);
    const rl = createInterface({ input: io.stdin, terminal: true });
    try {
      credentialsJson = await readPastedJson(rl, io.stdin, "Paste the JSON and press Enter:\n");
    } finally {
      rl.close();
    }
  }

  const result = await establishSession({
    credentials: credentialsJson,
    sessionPath,
    organizationId: options.organizationId,
    fetchImpl: deps.fetchImpl,
  });
  io.stdout(`Saved NEAR AI session to ${result.sessionPath}\n`);
  io.stdout(`Organization: ${result.organizationId}\n`);
  io.stdout(`Verified token rotation and live balance: $${result.remainingUsd.toFixed(2)} remaining\n`);
  io.stdout(`Refresh token expires at: ${result.refreshTokenExpiration ?? "unknown"}\n`);
  return 0;
}

async function runRefresh(options, deps) {
  const sessionPath = options.sessionPath;
  const result = await refreshSession({
    sessionPath,
    force: options.force,
    fetchImpl: deps.fetchImpl,
  });
  deps.io.stdout(
    result.refreshed
      ? "Refreshed and persisted the NEAR AI session tokens.\n"
      : "NEAR AI access token is still fresh; no refresh needed.\n",
  );
  return 0;
}

async function runStatus(options, deps) {
  const session = await readSession(options.sessionPath);
  const expiresAtMs = accessTokenExpiryMs(session);
  deps.io.stdout(`Session file: ${options.sessionPath}\n`);
  deps.io.stdout(`Organization: ${session.organizationId ?? "unknown"}\n`);
  deps.io.stdout(
    `Access token expires: ${expiresAtMs !== undefined ? new Date(expiresAtMs).toISOString() : "unknown"}\n`,
  );
  deps.io.stdout(`Refresh token expires: ${session.refreshTokenExpiration ?? "unknown"}\n`);
  return 0;
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const io = deps.io ?? {
    stdin: process.stdin,
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  };
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.stderr(`${error.message}\n`);
    return 1;
  }

  if (options.help || !options.command || options.command === "help") {
    io.stdout(HELP);
    return options.help ? 0 : options.command === "help" ? 0 : 1;
  }

  const resolved = {
    ...options,
    sessionPath: options.sessionPath ?? defaultSessionPath(deps.env ?? process.env),
  };
  const fullDeps = { ...deps, io, fetchImpl: deps.fetchImpl ?? globalThis.fetch };

  try {
    if (resolved.command === "login") return await runLogin(resolved, fullDeps);
    if (resolved.command === "refresh") return await runRefresh(resolved, fullDeps);
    if (resolved.command === "status") return await runStatus(resolved, fullDeps);
    io.stderr(`Unknown command: ${resolved.command}\n\n${HELP}`);
    return 1;
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return error?.code === "AUTH_REQUIRED" || error?.code === "SESSION_INVALID" || error?.code === "SESSION_MISSING" ? 2 : 1;
  }
}
