# [MEDIUM] No rate limiting or lockout anywhere, including the single-password Basic Auth gate

**File:** [`src/index.ts`](https://github.com/khromov/codebay/blob/deepsec/src/index.ts#L55-L94) (lines 55, 64, 94)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `rate-limit-bypass`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

Mochi.serve is configured with no rateLimit on any route, and I found no rate-limiting code in src/ at all. The whole product sits behind one shared password (BASIC_AUTH_PASSWORD, user defaults to admin), and everything past that gate is arbitrary code execution inside containers preloaded with the operator's GitHub and Claude credentials - plus, in the shipped GHCR image, root with --network host and full Docker-socket control of the host. credentialsOk (auth.server.ts:57-73) is constant-time but imposes no attempt limit, delay or lockout, so an unlimited online guessing attack is possible against the deployments the README tells users to expose (HOST=0.0.0.0 plus password, and the DooD container image). The same absence lets an unauthenticated client hammer the token-exempt /api/bridge/attention and /mcp endpoints, and lets an authenticated or rebinding caller drive paid Claude runs through the MCP run_agent tool without any spend throttle.

## Recommendation

Add a per-source-IP failure counter with exponential backoff / temporary lockout in front of credentialsOk, and apply Mochi's per-route rateLimit to /api/bridge/attention, /mcp and the instance-creation and agent-run routes. Consider requiring a minimum password length at boot.

## Revalidation

**Verdict:** true-positive

The absence is verified: `Mochi.serve` in src/index.ts passes port, hostname, idleTimeout, maxRequestBodySize, development, htmlShell, handle, proxy, csrf, filters and routes — no rateLimit, and no per-route limiter anywhere in the route table. A grep across src/ for rateLimit/lockout/throttle/backoff/attempt returns only unrelated hits (agent-run retry parsing, a client reconnect backoff in live.ts). Mochi does ship a limiter (runtime/rateLimit.ts, wired at Mochi.ts:718 via checkRouteLimit) so this is unused capability, not a missing feature. credentialsOk (auth.server.ts:57-73) is constant-time but has no counter, delay or lockout, and I confirmed the username is a fixed `admin` by default (config.server.ts:78) and no minimum password length is enforced — so the whole product reduces to one guessable secret. The concrete attack: against the deployments the project itself invites past loopback (README's `HOST=0.0.0.0` plus password, and the GHCR image that bakes HOST=0.0.0.0), an attacker loops Basic headers at network speed with no backoff, lockout or detection, and anything past the gate is arbitrary command execution in containers preloaded with the operator's GitHub and Claude credentials — root with the host daemon socket in the DooD image. The same absence leaves the two token-exempt endpoints (`/api/bridge/attention`, `/mcp`) and the paid `run_agent` tool unthrottled. Real and concrete; MEDIUM is appropriate for a hardening gap whose exploitability hinges on password strength.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
