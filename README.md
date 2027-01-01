# near-ai-session

> **Retired on 2027-01-01:** this standalone global CLI has been uninstalled from `/opt/homebrew`.
> The same locked `rt_` refresh logic now lives **built into `quota-axi`** on our local fork branch
> (`src/providers/nearai-session.ts` in `~/dev/quota-axi`, branch `sayre/local-nearai`), and re-login is
> handled by `node ~/dev/quota-axi/scripts/near-ai-login.mjs`. This repository is kept for reference only.

A tiny, dependency-free **single-owner session keeper** for NEAR AI Cloud Platform
(`https://cloud-platform.near.ai`).

NEAR AI's prepaid credit balance (`GET /v1/organizations/{org_id}/usage/balance`)
requires a **session access token**, not an inference API key (`sk-…`). Access
tokens last 60 minutes, and every refresh rotates the single-use `rt_…` refresh
token.

`near-ai-session` keeps one session file (`~/.config/near-ai/session.json` by
default, `NEAR_AI_SESSION_FILE` or `--file` to override) and guarantees that **at
most one refresh exchange per session happens at a time** across every process
on the machine:

- Cross-process lock built on atomic `mkdir` (reclaims stale locks from dead
  processes by atomically renaming them aside, never deleting a fresh holder).
- Re-reads the session file **inside** the lock and skips the network entirely
  when `accessToken` is still fresh (`exp` > now + 60s) unless `--force` is passed.
- Persists the rotated `refresh_token` atomically (temp file + `rename`, mode
  `0600`) **before** returning or doing anything else.
- Never retries 4xx. Retries once after a short delay on network/timeout/5xx
  failures, inside NEAR's documented idempotency window.
- Never prints token values to stdout, stderr, or logs.
- **Replays the session's `User-Agent` on refresh.** NEAR Cloud Platform's refresh endpoint
  requires `User-Agent` to match the browser that created the session (any other
  `User-Agent` gets an empty-body HTTP 401 even on an unused `rt_`). At `login`,
  `near-ai-session` reads the `user_agent` recorded for its JWT `sid` from
  `GET /v1/users/me/refresh-tokens`, saves it as `userAgent` in `session.json`, and
  sends that exact header on every refresh (also self-heals on first refresh if
  `userAgent` is absent).

## Install

```sh
npm install -g .
```

Requires Node.js 22.19+.

## Usage

### One-time login

Interactive (opens browser, prompts for pasted JSON):

```sh
near-ai-session login
```

Print URL without opening a browser (useful on a remote machine while the
browser is on another device — the OAuth callback happens on NEAR's public
domain, so any browser can complete it):

```sh
near-ai-session login --no-open
```

Non-interactive from stdin (accepts NEAR browser JSON `access_token` /
`refresh_token` or camelCase session keys):

```sh
near-ai-session login --from-stdin < login.json
```

`login` saves the initial session, performs one forced locked rotation to prove
the refresh token works and persists its rotated replacement, and verifies a
live balance read. Pass `--org <uuid>` when the account belongs to multiple
organizations.

### Refresh (used by `quota-axi` delegated refresh)

```sh
near-ai-session refresh
```

Exits `0` with no network call if `accessToken` is still fresh; otherwise
exchanges and persists the rotated pair. Exit codes:

- `0` — success (fresh or refreshed)
- `2` — session missing or refresh token rejected (HTTP 401); run `near-ai-session login`
- `1` — transient or operational failure; safe to retry later

### Status (local metadata only, never prints tokens)

```sh
near-ai-session status
```

## Consumer: `quota-axi` native `nearai` provider

`quota-axi` (with the native `nearai` provider, proposed in
[kunchenguid/quota-axi#447](https://github.com/kunchenguid/quota-axi/pull/447)) reads
`accessToken` and `organizationId` from this session file to publish NEAR balance as a
DeepSeek-style `credits` row in USD. On a stored-expired 401 with a refresh token present,
it delegates to fixed argv `near-ai-session refresh` through its own
`delegated-refresh.ts` contract, re-reads the file, and retries the balance read once —
so `quota-axi` itself never exchanges or writes credentials.

## Rule: do not share `rt_`

This session file is designed to have exactly one rotating owner. Do not copy
its `refreshToken` into another store or run ad-hoc `curl` refresh exchanges with
it — a single-use `rt_` spent by a second holder invalidates the chain and ends
this session.

## Tests

```sh
npm test
```

Zero dependencies, Node's built-in test runner, synthetic fixtures only.
