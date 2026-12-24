# [MEDIUM] Settings page form actions have no CSRF protection in development mode (drive-by DB deletion and settings tampering)

**File:** [`src/pages/Settings.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/pages/Settings.svelte#L110-L157) (lines 110, 157)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-csrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Every Settings mutation is a page form action (`/settings?/<name>`), not an `/api/` route: 38 forms in `src/components/SettingsView.svelte` POST `application/x-www-form-urlencoded` to `?/<action>` (e.g. `SettingsView.svelte:1014-1020`), and Mochi dispatches purely on the first query key starting with `/` (`node_modules/mochi-framework/src/Mochi.ts:787-794`) — no header, token or body marker gates dispatch, deliberately so the forms work without JS.

That leaves exactly one protection: Mochi's Origin check. The app's own CSRF guard is scoped to `path.startsWith('/api/')` (`src/lib/auth.server.ts:93-99`), so it never covers `/settings?/…`. And Mochi's check is downgraded to a `logger.warn` that lets the request through whenever `development` is true (`node_modules/mochi-framework/src/runtime/csrf.ts:136-141`), which `src/index.ts:62` wires to `MODE === 'development'` — set by the documented `bun run dev` script (`package.json:50`), alongside `HOST=0.0.0.0` and no `BASIC_AUTH_PASSWORD`. Basic Auth would not help regardless: browsers attach cached credentials to cross-site POSTs.

Attack scenario: while the developer runs `bun run dev`, any web page they visit auto-submits a cross-origin `<form method=POST action="http://localhost:6969/settings?/shutdown">`. The content type a plain HTML form sends is exactly what the check gates, so in dev it is allowed, and `deleteDatabaseAndShutdown()` runs (`src/routes.ts:564-567`) — the SQLite database is deleted and the manager exits. The same vector reaches `?/setCustomEnvVar` (plants an attacker-chosen secret into every future container's `containerEnv`, `src/routes.ts:506-520`), `?/claudeConfigDir` (repoints the host directory credential injections read from), `?/defaultImage` (attacker-chosen base image for the next instance), `?/mcpToggle` / `?/mcpRegenerateToken`, and `/instances/:id?/restart` (`src/routes.ts:204-211`). Responses stay unreadable cross-origin, so this is blind write access, not disclosure. Production is protected: with `proxy.origin` pinned, a mismatched or missing Origin is refused (`csrf.ts:126-147`).

## Recommendation

Do not let the CSRF decision depend on the dev flag for state-mutating routes: either pass `csrf.checkOrigin` strictly (and set `proxy.origin` in the dev script so same-origin dev POSTs still pass), or extend the app's own guard in `auth.server.ts` to require `x-codebay-request` / `x-mochi-action` on any POST that resolves to a page form action, not just paths under `/api/`. Destructive actions such as `shutdown` deserve a second factor (a confirmation token minted into the rendered page) regardless of mode.

## Revalidation

**Verdict:** true-positive

I traced this through the framework rather than taking it on faith. Page routes do get the CSRF check: requestSetup.ts:55 gives kind 'page' `csrf: true`, and buildRequestContext calls csrfCheck at :104-111 before middleware runs — so this is not confined to the composedFetch fallback. csrf.ts:89-141 then confirms the downgrade: a urlencoded form body passes isFormContentType, PUBLIC_ORIGIN is always set (config.server.ts:94 defaults to http://localhost:<PORT>) so the `expectedOriginConfigured` branch is skipped, the Origin mismatch is reached at :136, and with `development` true it logs a warning and returns null — allowed. index.ts:62 sets development from `MODE === 'development'`, which package.json's documented `dev` script supplies along with HOST=0.0.0.0 and no BASIC_AUTH_PASSWORD. auth.server.ts:93-99 scopes the x-codebay-request requirement to `path.startsWith('/api/')`, so `/settings?/…` is never covered, and the `csrf:check` filter in index.ts:75 only bypasses token-authenticated paths, leaving the (null) decision intact. Action dispatch needs no token: Mochi.ts:787-794 picks the first query key beginning with `/`. The named targets are all real page actions — shutdown (routes.ts:564) calls deleteDatabaseAndShutdown, setCustomEnvVar (:506) plants a value injected as containerEnv into every future container, claudeConfigDir (:377) repoints the host dir credential injections read, and /instances/:id?/restart exists at :204. Production is genuinely protected, as claimed, since development is false there. Two honest caveats that cap severity rather than void it: the dev configuration is already passwordless on 0.0.0.0 (so LAN attackers need no CSRF at all), and Chromium's newer Local Network Access gating may interfere with some public-site initiators — though form submissions are navigations, and Firefox/Safari do not implement it. The marginal risk is a drive-by on the developer's own browser from outside the LAN; blind-write-only, as the finding says. MEDIUM stands, and this is exactly the pattern the project's own review notes say to flag (a mutating route outside /api/).

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
