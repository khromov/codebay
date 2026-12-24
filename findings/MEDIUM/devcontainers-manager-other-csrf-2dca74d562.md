# [MEDIUM] Settings form actions bypass the x-codebay-request CSRF guard and are unprotected in development mode

**File:** [`src/components/SettingsView.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/components/SettingsView.svelte#L1017-L2609) (lines 1017, 1191, 1851, 2609)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-csrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Every settings control posts to a Mochi page form action (`POST /settings?/<action>`), i.e. a state-mutating route that does NOT sit under `/api/`. The app's own CSRF guard in `src/lib/auth.server.ts:93-99` is explicitly scoped to `path.startsWith('/api/')`, so none of these ~38 actions require the `x-codebay-request` header. Their only protection is Mochi's Origin check — and `node_modules/mochi-framework/src/runtime/csrf.ts:136-141` downgrades that check to a `logger.warn` and ALLOWS the request whenever `development` is true. `src/index.ts:62` sets `development: process.env.MODE === 'development'`, and the documented `bun run dev` script sets `MODE=development` together with `HOST=0.0.0.0` and no `BASIC_AUTH_PASSWORD`.

Mochi dispatches the action from any query-string key beginning with `/` and then calls `req.formData()` (Mochi.ts ~L786-830), so a plain cross-site HTML form reaches it with no preflight: `<form method="POST" action="http://localhost:6969/settings?/shutdown">`. Toggle actions only need `<input name="enabled" value="on">`. Every confirmation in this file is client-side `confirm()` inside the `enhance` submit callback (lines 197, 973) — the server-side handlers in `src/routes.ts` perform no re-confirmation.

Reachable impact from a single drive-by page while the operator has a dev-mode manager open:
- `?/shutdown` (line 2609) -> `deleteDatabaseAndShutdown()` -> `deleteAllInstances()` removes every container and image, then `rm -rf DATA_DIR` and `process.exit(0)`: total, unrecoverable loss of all sandboxes, workspace copies and the SQLite DB.
- `?/defaultImage` (line 1191) -> `setOption('default_image', ...)` with no validation; `writeOverrideConfig` writes it as `config.image` (devcontainer.server.ts:638), so the next instance created from a folder with no devcontainer.json boots an attacker-chosen image — into which the injection registry then plants the operator's `gh` token, Claude Code credentials and custom env secrets. That is credential theft.
- `?/customEndpointToggle` + `?/customBaseUrl` (line 1851) + `?/customToken` silently repoint Claude Code at an attacker-controlled LiteLLM/Bedrock endpoint on the next create/rebuild, exfiltrating prompts and workspace contents.
- `?/claudeConfigDir`, `?/githubToken`, `?/claudeToken`, `?/rebuildAllNoCache`, `?/copyIgnorePatterns`, `?/setCustomEnvVar` are all equally reachable.

In production mode (`bun run start`, `bunx codebay`, the GHCR image) Mochi's Origin check does enforce against PUBLIC_ORIGIN/TRUSTED_ORIGINS, so this is scoped to dev-mode managers — but the repo's own guard was written precisely because 'on an unauthenticated localhost server it's the only thing between a malicious page and the destructive endpoints', and it does not cover this surface.

## Recommendation

Make the `x-codebay-request` requirement path-independent: in `basicAuth`, require the header on every mutating request (POST/PUT/PATCH/DELETE) rather than only those under `/api/`, exempting just `tokenAuthenticated()` paths and the `/p/:id/*` proxy passthrough. Mochi's `enhance` can send the header, and for the no-JS fallback add a same-origin check of your own (compare `Origin`/`Sec-Fetch-Site` against PUBLIC_ORIGIN) that runs in every mode. Alternatively stop handing `development: true` to the CSRF layer (keep the dev warning but still block), and add server-side confirmation (e.g. a required typed-token field) to `?/shutdown` and `?/rebuildAllNoCache`.

## Revalidation

**Verdict:** true-positive

Every link in this chain checks out. The forms at SettingsView.svelte ~1017/1191/1851/2609 are `method="POST" action="?/<name>"` page actions (I read all four: `?/defaultMode`, `?/defaultImage`, `?/customBaseUrl`, `?/shutdown`), and `routes.ts:291-568` defines ~38 such actions. `basicAuth`'s `x-codebay-request` guard is explicitly `path.startsWith('/api/')` (auth.server.ts:93-99), so none of them require it. The only other control is Mochi's Origin check, which runs for page kind (requestSetup.ts:55-56, 104-111) but returns `null` with a `logger.warn` when `development` is true (csrf.ts:136-141); `src/index.ts:62` passes `development: process.env.MODE === 'development'`, and package.json's `dev` script is `MODE=development … HOST=0.0.0.0` with no `BASIC_AUTH_PASSWORD`, so in that mode `basicAuth` short-circuits at line 101 and nothing blocks a cross-site form POST. Mochi has no CSRF token/nonce whatsoever (confirmed by grep), action dispatch accepts any query key beginning with `/` (Mochi.ts:788-793) and parses `req.formData()` (line 814), so a plain `<form method=POST action="http://localhost:6969/settings?/shutdown">` with no JS suffices; `enhance`'s `confirm()` calls are client-side only and the server handlers re-confirm nothing. The named impacts are accurate: `?/shutdown` → `deleteDatabaseAndShutdown()` which is `deleteAllInstances()` → `closeDb()` → `rm(DATA_DIR, {recursive:true})` → `process.exit(0)` (instances.server.ts:967-972); `?/defaultImage` stores an unvalidated image that `writeOverrideConfig` writes as `config.image` for any devcontainer-less folder (devcontainer.server.ts:638, fed from instances.server.ts:510), after which the injection registry plants the gh token, Claude credentials and custom env secrets into that attacker-chosen image; `?/customEndpointToggle` + `?/customBaseUrl` + `?/customToken` are three independent actions an attacker can set in one page, and `claude-code-custom.ts:31-56` exports the stored base URL as `ANTHROPIC_BEDROCK_BASE_URL` on the next provision. Production is genuinely safe (`proxy.origin = PUBLIC_ORIGIN` is always non-empty, so the mismatch branch 403s, and a missing Origin is also blocked), which correctly scopes this to dev-mode managers — but that is the repo's own documented dev workflow, and the gap is untested (auth.isolated.test.ts exercises only `/api/` and WS paths). MEDIUM is fair given the dev-mode scope despite the destructive/credential-theft payloads.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-23)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
