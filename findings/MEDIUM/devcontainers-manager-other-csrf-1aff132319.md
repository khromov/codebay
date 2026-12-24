# [MEDIUM] CSRF guard scoped to `/api/` leaves page form actions unprotected; in development mode Mochi's origin check is warn-only, so `POST /settings?/shutdown` destroys all state cross-origin

**File:** [`src/lib/auth.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/auth.server.ts#L93-L101) (lines 93, 94, 99, 101)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-csrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The `x-codebay-request` check at L93-99 is gated on `path.startsWith('/api/')`. Mochi form actions are POSTs to the *page* path (`POST /settings?/<action>`, `POST /instances/:id?/restart`), so they never match that prefix and fall through to L101-103 — where an unset `BASIC_AUTH_PASSWORD` resolves them unauthenticated. The only remaining guard is Mochi's own origin check.

That guard is disabled in development: `csrfCheckDefault` logs a warning and returns `null` (allow) when `development` is true (node_modules/mochi-framework/src/runtime/csrf.ts L136-141). `index.ts` L62 sets `development: process.env.MODE === 'development'`, and `package.json`'s `dev` script is `MODE=development DISABLE_OPEN_BROWSER=1 DATA_DIR=./.codebay HOST=0.0.0.0 bun src/index.ts` — development mode, bound to all interfaces, with no `BASIC_AUTH_PASSWORD`. AGENTS.md documents `bun run dev` as the primary workflow, and the project memory notes the user's own :6969 server mode "varies (prod vs dev)".

The action is selected from the first query-string key beginning with `/` and the body is read with `req.formData()` (Mochi.ts L787-793, L812) — precisely what a cross-origin HTML form produces, with no preflight. So any page the operator visits while a dev server is up can submit:

  <form method=POST action="http://localhost:6969/settings?/shutdown"><input name=x></form>

which invokes `shutdown` (routes.ts L564-567) → `deleteDatabaseAndShutdown()` → `deleteAllInstances()`, then `rm(DATA_DIR, {recursive:true, force:true})` and `process.exit(0)`: every container, every workspace copy, the SQLite DB, and the Claude transcript mirrors, gone. Other reachable actions are worse than destructive — `?/customEndpointToggle` + `?/customBaseUrl` + `?/customToken` (routes.ts L432-448) silently redirect every sandbox's Claude traffic, prompts and source included, to an attacker-controlled endpoint on the next rebuild; `?/githubToken`/`?/claudeToken` overwrite the stored credentials; `?/claudeConfigDir` repoints the host dir credentials are read from.

Note this is not merely "dev mode is insecure by design": the `/api/` guard was deliberately written to hold "even with no password set" (L75-78), and it simply does not cover this route shape.

## Recommendation

Drop the `/api/` prefix condition and require the guard for every mutating request that is not `tokenAuthenticated()` — i.e. `if (!tokenAuthenticated(path) && MUTATING_METHODS.has(method) && header == null) return csrfRejected()`. Page form actions already go through `apiFetch`-style enhancement in the UI, but a no-JS form post would then need a hidden token instead; alternatively add a same-origin `Origin`-vs-allowlisted-host check for mutating page POSTs so the no-JS path still works. Either way, do not rely on Mochi's origin check, which is a no-op under `MODE=development`.

## Revalidation

**Verdict:** true-positive

Not a duplicate of F7: different root cause (guard scoped to `/api/` vs. no Host allowlist), different prerequisite (a plain cross-origin form post, no rebinding needed), different fix. Every link verified. The `x-codebay-request` check is gated on `path.startsWith('/api/')` (auth.server.ts:93-94); Mochi form actions are POSTs to the *page* path, with the action picked from the first query key beginning with `/` and the body read via `req.formData()` (Mochi.ts:787-793, 812) — precisely what a cross-origin `<form>` produces, with no preflight — so they never match that prefix and fall to line 101, which resolves unauthenticated when no password is set. The only remaining guard is `csrfCheckDefault`, and in development it logs a warning and returns `null` on an origin mismatch (csrf.ts:136-141); `index.ts:62` sets `development: process.env.MODE === 'development'`, and the `dev` script is `MODE=development DISABLE_OPEN_BROWSER=1 DATA_DIR=./.codebay HOST=0.0.0.0 bun src/index.ts` — development, bound to all interfaces, no `BASIC_AUTH_PASSWORD`. I confirmed the payoff: `shutdown` (routes.ts:564-567) calls `deleteDatabaseAndShutdown()`, which is `deleteAllInstances()` → `closeDb()` → `rm(DATA_DIR, {recursive, force})` → `process.exit(0)` (instances.server.ts:967-972) — every container, workspace copy, the SQLite DB and the Claude mirrors. The `customEndpointToggle`/`customBaseUrl`/`customToken` trio (routes.ts:432-448) is arguably worse, silently repointing every sandbox's Claude traffic on the next rebuild, and `claudeConfigDir` repoints the host dir credentials and skills are read from (which also widens F3's reach). In production the pinned `PUBLIC_ORIGIN` does block this, so the exploit is development-scoped — but dev mode is this project's documented primary workflow, the memory notes the user's own :6969 server mode varies, and auth.server.ts:75-78 states the guard is meant to hold with no password set, which it simply does not for this route shape. MEDIUM is right.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
