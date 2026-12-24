# [BUG] spawnCapture has no timeout, so a prompting or hung host binary wedges SSR and piles up processes

**File:** [`src/lib/spawn.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/spawn.server.ts#L7-L13) (lines 7, 13)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

spawnCapture awaits `proc.exited` with no timeout and never kills the child. Several callers are on hot paths: `devcontainerCliAvailable()` runs from `reconcilePreflight()` on a 5s `setInterval` that does not await the previous tick (instances.server.ts:327), and `readGhToken()` / `locateClaudeCredentials()` run from `preflight()`, which is awaited in the `serverProps` of `/`, `/ide/:id` and `/settings`. On macOS `security find-generic-password -w` can block indefinitely on a Keychain-unlock dialog, and `gh auth token` can block on a credential helper; a hung `devcontainer --version` is then re-spawned every 5 seconds for as long as the condition lasts. The failure mode is a page that never renders plus an unbounded number of orphaned child processes. Not a security issue — `cmd` is always a static argv array (no shell), and the only non-literal element is `host` in github-credentials.ts:37, which is constrained to /^[A-Za-z0-9.-]+$/ at readGhHosts (github-credentials.ts:79) — but worth fixing.

## Recommendation

Add a timeout option (default a few seconds) that `proc.kill()`s and resolves null, and guard `reconcileAndBroadcast` with an in-flight flag so ticks cannot overlap.

## Revalidation

**Verdict:** true-positive

The structural defect is exactly as described and I verified every call-site claim. `spawnCapture` (spawn.server.ts:7-13) awaits `Promise.all([new Response(proc.stdout).text(), proc.exited])` with no timeout and never calls `proc.kill()`, so a child that blocks while holding stdout open leaves the promise pending forever. The hot paths check out: `streamOpen` installs `setInterval(() => void reconcileAndBroadcast(), 5000)` at instances.server.ts:327 — fire-and-forget, with no in-flight guard — and that chain reaches `devcontainerCliAvailable()` → `spawnCapture([...devcontainerBin(), '--version'])` (devcontainer.server.ts:396), so a hung probe is re-spawned every 5 seconds indefinitely. `preflight()` (routes.ts:99-119) awaits every registered injection's `auth.status()`, which includes `locateClaudeCredentials()` → `spawnCapture(['security','find-generic-password',...])` (claude-code-credentials.ts:74) and `readGhToken()` → `spawnCapture(['gh','auth','token',...])` (github-credentials.ts:37), and it is awaited inside `serverProps`, so a blocked child means a page that never renders. One factual correction: the finding lists `/`, `/ide/:id` and `/settings`, but `/settings`' `serverProps` (routes.ts:223+) does not call `preflight()` — the third consumer is the dev-only `/debug` route (routes.ts:779). That does not change the conclusion. I also independently confirmed the finding's own 'not a security issue' disclaimer: every `spawnCapture` argv in the tree is a static array with no shell, and the only non-literal element is `host` in github-credentials.ts:37, constrained by `parseGhHosts`' `/^([A-Za-z0-9._-]+):$/gm` match. The hang itself (macOS SecurityAgent unlock prompt, a blocking gh credential helper) is environment-dependent, which is why the finding's medium confidence and BUG severity are both appropriate.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-30)
