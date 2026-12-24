# [MEDIUM] Unauthenticated, cross-site-reachable log injection on the bridge endpoint

**File:** [`src/routes.ts`](https://github.com/khromov/codebay/blob/deepsec/src/routes.ts#L722-L736) (lines 722, 727, 736)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-log-injection`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

/api/bridge/attention is exempt from Basic Auth and from Mochi's CSRF filter (auth.server.ts:46-48 tokenAuthenticated, src/index.ts:75), so a plain cross-site form POST reaches the handler with no preflight. The console.log at L727-729 prints the raw, unvalidated, unbounded `id` and `state` query parameters before the token check at L736. searchParams.get URL-decodes, so %0A becomes a real newline: an attacker can forge arbitrary [bridge] log lines, inject ANSI escapes into the operator's terminal, or flood the log with megabyte values at an unthrottled request rate. The consoleLogger:line filter in index.ts:85 drops the framework's request line for this path but not the handler's own console.log. Reachable by any local process, any container via host.docker.internal, any LAN host under HOST=0.0.0.0, and any website the operator visits.

## Recommendation

Move the console.log below the token check at L736, and sanitize/length-cap `id` and `state` before logging (strip control characters, truncate to e.g. 64 chars). Validate `id` as a UUID and `state` against the three known literals up front.

## Revalidation

**Verdict:** true-positive

Every step verifies. tokenAuthenticated (auth.server.ts:46-48) matches `/api/bridge/`, and basicAuth returns `resolve(event)` for it at L82 before any CSRF-header or WS-origin logic runs; index.ts:75's `csrf:check` filter returns null (bypass) for the same paths. So a plain cross-site HTML form POST — a simple request needing no preflight — reaches the handler, with `id` and `state` surviving in the form action's query string. routes.ts:727-729 then prints both raw, unvalidated and length-unbounded, and only at L736 does the constant-time bridge_token comparison run; L738's rejection warning prints the raw `id` as well. `URLSearchParams.get` returns percent-decoded values, so `%0A` is a real newline and `%1b` a real ESC, letting an attacker forge `[bridge] accepted id=… → attention=done` lines and push ANSI escapes into whatever terminal the operator is tailing. I confirmed the filter at index.ts:76-89 does not help: `consoleLogger:line` governs lines Mochi's own logger emits (it is why the request log drops token-authed paths) and has no bearing on a route handler's direct `console.log`. Reachable from any local process, any container via host.docker.internal, any LAN host under HOST=0.0.0.0, and any website the operator visits. Two calibrations on the description: 'megabyte values' is overstated, since Bun caps the request line/headers well below that, and real-world impact is at the low end of MEDIUM because nothing downstream parses these logs — the harm is log forgery and terminal escape injection, not a parser exploit. The fix (move the log below L736, validate `id` as a UUID and `state` against the three literals, cap length) is correct and cheap.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-10-12)
