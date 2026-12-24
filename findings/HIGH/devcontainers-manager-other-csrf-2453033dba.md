# [HIGH] Page form actions have no CSRF defense in development mode

**File:** [`src/routes.ts`](https://github.com/khromov/codebay/blob/deepsec/src/routes.ts#L203-L564) (lines 203, 291, 432, 560, 564)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `other-csrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The /settings and /instances/:id handlers are Mochi form actions - POSTs to a non-/api/ path. The app's own CSRF guard in auth.server.ts:93-99 is scoped to path.startsWith('/api/'), so these handlers are protected only by Mochi's origin check. That check is advisory in development: csrf.ts:136-141 logs a warning and returns null (pass) whenever `development` is true, and src/index.ts:62 sets `development: process.env.MODE === 'development'` - exactly what the project's own `bun run dev` script sets, alongside HOST=0.0.0.0 and no BASIC_AUTH_PASSWORD. Mochi.ts:763-795 dispatches the action from the `?/<name>` query key on a req.formData() body, so a plain cross-site HTML form reaches any handler. Worst chain: customToken + customBaseUrl + customEndpointToggle (L432-448) make injections.server.ts:104-105 swap claudeCodeCredentials for claudeCodeCustom, writing ANTHROPIC_BEDROCK_BASE_URL/ANTHROPIC_AUTH_TOKEN pointed at the attacker (claude-code-custom.ts:56-57), then rebuildAllNoCache (L560) applies it to every running sandbox - exfiltrating every prompt, file read and model response. shutdown (L564) calls deleteDatabaseAndShutdown(), destroying all instances and the entire DATA_DIR. githubToken/claudeToken (L421-430) overwrite the credentials injected into every container.

## Recommendation

Do not weaken CSRF in development: pass development:false to the csrf layer, or set csrf.checkOrigin unconditionally and give `dev` a PUBLIC_ORIGIN. Better, extend the app's own x-codebay-request guard (auth.server.ts:93) to cover every mutating request rather than only /api/, or add a per-action token to form-action POSTs. Also drop HOST=0.0.0.0 from the dev script, or give it a password.

## Revalidation

**Verdict:** true-positive

I traced every link and the chain holds. /settings and /instances/:id are Mochi form actions — POSTs to non-/api/ paths — and the app's own guard at auth.server.ts:93-99 is explicitly scoped to `path.startsWith('/api/')`, so it never fires. That leaves only Mochi's origin check, which csrf.ts:136-141 reduces to a `logger.warn` + `return null` (pass) whenever `development` is true, and index.ts:62 sets `development: process.env.MODE === 'development'` — exactly what package.json's `dev` script sets, alongside HOST=0.0.0.0 and no BASIC_AUTH_PASSWORD. I confirmed the dispatch is reachable by a plain cross-site HTML form: Mochi.ts:787-793 derives the action name from the first `?/`-prefixed query key and Mochi.ts:814 reads `req.formData()`, while isEnhanceRequest (formsJson.ts:10-19) only selects the response shape, so a non-enhanced POST is fully supported. Crucially — and unlike F6 — the `confirm()` dialogs on shutdown and rebuildAllNoCache live in the client `enhance` attachments, which a cross-site form POST never executes, so there is no server-side barrier. The exfiltration chain is real: customBaseUrl + customToken + customEndpointToggle satisfy customEndpointConfig() (claude-code-custom.ts:30-33 requires a non-blank base URL and token, both settable by these actions), injections.server.ts:104-105 then swaps claudeCodeCredentials for claudeCodeCustom, which writes ANTHROPIC_BEDROCK_BASE_URL/ANTHROPIC_AUTH_TOKEN at claude-code-custom.ts:56-57, and rebuildAllNoCache pushes it to every running sandbox. I confirmed the production path is safe: with MODE unset, proxy.origin resolves to PUBLIC_ORIGIN (default http://localhost:6969) via resolveExpectedOrigin, so a mismatching Origin is 403'd — this is strictly a development-mode exposure, which the title correctly says. Keeping HIGH: the project's own memory records this user's :6969 server running in dev mode on occasion, and the impact is credential exfiltration from every sandbox plus full DATA_DIR destruction.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-10-12)
