# [MEDIUM] `?/restart` page action inherits the same CSRF gap as the settings actions

**File:** [`src/components/InstanceView.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/components/InstanceView.svelte#L225) (lines 225)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-csrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The restart form at line 225 posts to the `/instances/:id?/restart` page action, which calls `rebuildInstance(params.id!)` (src/routes.ts:204-211). Like the settings actions, it is a state-mutating route outside `/api/`, so `basicAuth`'s `x-codebay-request` check (src/lib/auth.server.ts:93-99) never applies, and its only protection is Mochi's Origin check — which is disabled (warn-only) whenever `MODE=development` (runtime/csrf.ts:136-141, src/index.ts:62). A cross-site form POST therefore tears down and recreates the container, killing any in-flight Claude Code session (`rebuildInstance` -> `cancelActiveRun`) and discarding the container filesystem.

Exploitability is lower than the settings surface because the attacker must know the instance's UUIDv4, which is never readable cross-origin (every response that carries it is same-origin-only or opaque), so this is mainly a reason to fix the shared root cause rather than a standalone high-impact bug. The same file's JSON calls (`/api/instances/:id/ports`, `/rebuild`, `/upload`) are correctly protected, because `apiFetch` attaches `X-Codebay-Request` and those paths are under `/api/`.

## Recommendation

Fix centrally in `basicAuth` by applying the mutating-request header/origin check to all paths rather than only `/api/` (see the SettingsView finding). No change is needed in this component once the handle covers page actions.

## Revalidation

**Verdict:** true-positive

The mechanism is confirmed and identical to F3. `src/components/InstanceView.svelte:225` is `<form method="POST" action="?/restart">`, dispatched by Mochi's page-action handler (Mochi.ts:763-851), which selects the action from any query key starting with `/` (lines 788-793), calls `req.formData()` (line 814) — so a plain cross-site urlencoded form reaches it with no preflight — and invokes the handler at line 839. That handler is `routes.ts:204-211`, calling `rebuildInstance(params.id!)`; note the action runs *before* `renderComponent`/`serverProps`, so the page's own 404-on-unknown-id guard never gates it. `basicAuth`'s header check is scoped to `path.startsWith('/api/')` (auth.server.ts:93-99), so it does not apply, and the only remaining control — Mochi's Origin check, run inside `buildRequestContext` (runtime/requestSetup.ts:104-111, `KIND_POLICY.page.csrf === true`) — is downgraded to `logger.warn` + allow when `development` is true (csrf.ts:136-141), which `src/index.ts:62` sets from `MODE=development`, exactly what the documented `bun run dev` script passes. Mochi has no CSRF token mechanism at all (I grepped: only the Origin check exists), so nothing else intervenes. What holds this well below F3 is the id: instances are keyed by `crypto.randomUUID()` (instances.server.ts:669), 122 bits, and with no CORS headers it is never readable cross-origin — so a blind drive-by cannot target it, and the impact when it can (container torn down, in-flight run cancelled via `cancelActiveRun`) is a DoS, not data loss, since the workspace lives on a host bind mount under DATA_DIR. I keep it a true positive because the defect is real, verified, untested (`auth.isolated.test.ts` covers only `/api/` and WS paths), and ids do leak through ordinary user behaviour (copied URLs, screenshots, shared machines) — but it is the weakest of the three CSRF findings and is fixed by the same central change as F3. Not marked duplicate: the duplicate rule is file-scoped and F3 lives in a different component.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-23)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
