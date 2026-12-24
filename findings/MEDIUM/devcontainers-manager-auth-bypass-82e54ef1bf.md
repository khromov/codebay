# [MEDIUM] No Host-header validation: DNS rebinding makes a remote page same-origin, defeating the CSRF guard that substitutes for auth by default

**File:** [`src/lib/auth.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/auth.server.ts#L31-L101) (lines 31, 35, 93, 101)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Nothing in the request path validates the `Host` header against a configured origin.

`wsOriginOk` (L31-39) compares the `Origin` header against `request.headers.get('host')` — i.e. the request is validated against a value the same request supplied, so any hostname that matches itself passes. `PUBLIC_ORIGIN` exists (config.server.ts L94) but is only wired into Mochi's `proxy.origin` for its CSRF origin comparison, and that comparison is skipped entirely for non-form content types: `csrfCheckDefault` returns `null` when `isFormContentType()` is false (node_modules/mochi-framework/src/runtime/csrf.ts L105-107, L60-68 — the set is only urlencoded/multipart/text-plain). Every `Mochi.api` JSON route therefore has exactly one CSRF defense: the `x-codebay-request` header check at L93-99. And `BASIC_AUTH_PASSWORD` defaults to `''` (config.server.ts L79), so L101 resolves every request unauthenticated — the documented default for local use.

Attack: the operator visits `http://rebind.attacker.test:6969`, whose DNS record is re-resolved to `127.0.0.1` after the document loads. The page is now same-origin with the manager, so it may set custom headers without a preflight and read responses. `wsOriginOk` passes (Origin host == Host host == `rebind.attacker.test:6969`), the `x-codebay-request` header is settable, and no password is required. The page can then: `POST /api/instances` to create an instance from any absolute host path; `GET /api/browse?path=/Users/<user>/.ssh` to enumerate the host filesystem and read the response; `GET /api/stream` for the full instance list; `POST /api/instances/:id/delete`; and reach `/p/:id/*`, which proxies code-server (running `--auth none`) and hands over a shell inside a container that the injections have already seeded with the operator's `gh` token and `~/.claude` credentials.

The comment at L75-78 states the design intent exactly — "on an unauthenticated localhost server it's the only thing between a malicious page and the destructive endpoints" — and rebinding is the standard way that assumption fails for a localhost service. The boot warning (`index.ts` L21-23) tells the operator the server is "unprotected", which reads as "local processes only"; rebinding turns that into "any web page the operator visits". `HOST=0.0.0.0` (which `bun run dev` sets) widens it further to the LAN.

## Recommendation

Reject requests whose `Host` header is not in an allowlist, early in `basicAuth` (before `tokenAuthenticated`, so `/mcp` and `/api/bridge/` are covered too). Derive the allowlist from `new URL(PUBLIC_ORIGIN).host`, each entry of `TRUSTED_ORIGINS`, and `127.0.0.1:PORT`/`localhost:PORT`/`[::1]:PORT`. In `wsOriginOk`, compare the parsed `Origin` against that same allowlist rather than against the request's own `Host`. This is the only defense that works regardless of whether a password is set.

## Revalidation

**Verdict:** true-positive

I verified each premise independently rather than taking the chain on faith. Host validation: a repo-wide search for the Host header returns exactly one hit — `wsOriginOk`'s `new URL(origin).host === request.headers.get('host')` (auth.server.ts:35) — so the request is validated against a value the same request supplied; nothing anywhere compares Host to a configured origin. `PUBLIC_ORIGIN` (config.server.ts:94) is wired only into Mochi's `proxy.origin` (index.ts:66-68), and `resolveExpectedOrigin` returns it verbatim (runtime/proxy.ts:57-60). Mochi does run `csrfCheck` for page and api kinds (KIND_POLICY in runtime/requestSetup.ts:55-64, 104-111) — the finding's phrasing understates this slightly — but `csrfCheckDefault` returns `null` whenever `isFormContentType()` is false, and that set is only urlencoded/multipart/text-plain/missing (csrf.ts:60-68, 105-107). So every `Mochi.api` JSON route's sole CSRF defense is the `x-codebay-request` header at auth.server.ts:93-99, and `BASIC_AUTH_PASSWORD` defaults to `''` (config.server.ts:79), making line 101 resolve everything unauthenticated. Under a rebind the page's origin is literally `http://<attacker-host>:6969`, so the browser treats the API as same-origin: no preflight, custom headers allowed, responses readable, and `wsOriginOk` passes because Origin.host and Host are the same attacker string (the existing test suite's own fixtures use an arbitrary `host: 'codebay.test'`, showing nothing constrains it). Reachable from there: `POST /api/instances`, `GET /api/browse`, `GET /api/stream`, `POST /api/instances/:id/delete`, and `/p/:id/*`, which proxies a `--auth none` code-server inside a container already seeded with the operator's gh token and `~/.claude` credentials. One correction worth noting: page *form* actions stay protected in production even under rebinding, because the Origin would be the attacker hostname and `PUBLIC_ORIGIN` is pinned to localhost — the rebinding reach is the JSON API, the WS routes and the proxy, which is still full compromise. Mitigating factors that keep me at MEDIUM rather than HIGH: it needs the operator to visit a hostile page while the manager runs with the default empty password (with a password set, the browser won't attach cached credentials to a different hostname), and Chrome's emerging Local Network Access gating may interpose a prompt (Firefox/Safari do not). Host-allowlisting in `basicAuth` is the standard fix and the only one that works regardless of password.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
