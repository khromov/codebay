# [MEDIUM] /api/browse is a side-effecting GET with no method check, outside both CSRF guards

**File:** [`src/lib/picker.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/picker.server.ts#L29-L56) (lines 29, 47, 56)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-csrf-get-side-effect`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`browse()` stats and enumerates any path the caller names (L29-47) — intended behaviour for the folder picker — but it also *writes* persisted state on every call: `setOption(LAST_VIEWED_FOLDER, target)` at L56. Its route (routes.ts:571-577) never checks `event.method`, and `Mochi.api` registers one handler for all verbs (verified in mochi-framework/src/Mochi.ts:930-993, wrapped in `withHead`). Because GET/HEAD are in neither `MUTATING_METHODS` (auth.server.ts:8) nor Mochi's `DEFAULT_PROTECTED_METHODS`, a plain `GET /api/browse?path=/Users/victim/.ssh` is subject to no CSRF control at all: any page the operator visits can fire it with `<img>`/`fetch(mode:'no-cors')` and silently drive `stat`/`readdir` syscalls on arbitrary host paths and overwrite the picker's persisted folder. The JSON body is not readable cross-origin, but existence/size is inferable from response timing (a missing path rejects immediately, a large directory takes measurably longer), giving a blind host-filesystem oracle. The write side needs no oracle at all. With no password set this needs only loopback reachability, which the rebinding issue above also supplies.

## Recommendation

Make the route explicitly GET-only and side-effect-free: move the `setOption(LAST_VIEWED_FOLDER, …)` write out of `browse()` into a separate POST route that goes through the `x-codebay-request` guard (or require the CSRF header on this route too, since only the app's own JS calls it). Returning `Cache-Control: no-store` and rejecting requests that carry a cross-site `Sec-Fetch-Site` header would also harden it.

## Revalidation

**Verdict:** true-positive

Every structural claim checks out. The route (routes.ts:571-577) is `Mochi.api(async ({ url }) => …)` with no `event.method` test, unlike its neighbours (`/api/settings/filter`, `/api/settings/theme`, `mutationRoute`) which all 405 the wrong verb. `Mochi.api` returns `withHead(bunRouteValue)` where `bunRouteValue` is a bare function (Mochi.ts:936-993); `withHead` only wraps HEAD post-processing (utils/index.ts:261-268), and Bun dispatches a bare function route for every method — so GET reaches the handler. `browse()` is genuinely side-effecting: `setOption(LAST_VIEWED_FOLDER, target)` at picker.server.ts:56 runs on every successful call, after `stat`/`readdir` on the caller-named path. Neither CSRF layer covers it: GET is absent from `MUTATING_METHODS` (auth.server.ts:8) and from Mochi's `DEFAULT_PROTECTED_METHODS` (csrf.ts:26), and `csrfCheckDefault` additionally short-circuits on non-form content types. Worth adding to the finding: this is exploitable even *with* a password set, because browsers auto-attach cached Basic credentials to cross-site subresource requests — which is precisely the reason auth.server.ts:11-12 says the custom header exists. Where I'd temper the finding is impact: the response is opaque cross-origin, so there is no data disclosure; what an attacker page actually achieves is overwriting a remembered picker folder and a coarse existence/size timing oracle over host paths. That is a real but minor CSRF, sitting at the very bottom of the MEDIUM band (there is no lower security tier in this scale), so I've left the severity as reported.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
