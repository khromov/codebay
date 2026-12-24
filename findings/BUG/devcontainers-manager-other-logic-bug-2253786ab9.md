# [BUG] Pre-publish gate inherits BASIC_AUTH_PASSWORD, so every probe gets 401 and the release check fails spuriously

**File:** [`scripts/verify-package.ts`](https://github.com/khromov/codebay/blob/deepsec/scripts/verify-package.ts#L64-L94) (lines 64, 65, 94)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The spawned server inherits the full host environment via `...process.env` (L65) and overrides only MODE, PORT, HOST, DATA_DIR and DISABLE_OPEN_BROWSER. BASIC_AUTH_PASSWORD is not overridden, so if that variable is exported anywhere in the environment running `bun run verify:package` — a developer shell, or a CI job that sets it for other steps — the booted copy enables the global basicAuth gate (config.server.ts L79, auth.server.ts L101-103).

Every probe in this script is unauthenticated: `fetch(base + '/')` (L81) gets a 401, so `res?.ok` is false for all 60 iterations, `html` stays undefined, and the script reports the misleading `server never answered on http://127.0.0.1:PORT within 30s` (L94). `fetch(base + '/sounds/done.wav')` (L99) likewise 401s and reports `the packed tarball is not serving static assets` (L102). Both messages point the reader at packaging bugs that do not exist, and this runs immediately before `npm publish` in .github/workflows/release.yml (L112), so a release is blocked by a diagnosis that sends the investigation in the wrong direction.

The same class of leak applies to other inherited settings the script means to control — PUBLIC_ORIGIN and TRUSTED_ORIGINS, for instance, feed Mochi's CSRF/origin configuration in the child.

## Recommendation

Explicitly neutralise the env vars the probes depend on: add `BASIC_AUTH_PASSWORD: ''`, `BASIC_AUTH_USERNAME: ''`, `PUBLIC_ORIGIN: ''` and `TRUSTED_ORIGINS: ''` alongside the existing overrides (or build the child env from an allowlist rather than spreading process.env). Separately, treat a 401 distinctly in the wait loop so the failure message names the real cause instead of claiming the server never answered.

## Revalidation

**Verdict:** true-positive

The code reads exactly as described. scripts/verify-package.ts:63-74 spawns the installed `codebay` shim with `env: {...process.env, MODE: '', PORT, HOST, DATA_DIR, DISABLE_OPEN_BROWSER}` — `BASIC_AUTH_PASSWORD` is inherited, not neutralised. If it is exported in the invoking environment, the child's `config.server.ts:79` picks it up and `basicAuth` (auth.server.ts:101-103) challenges every request, including page routes, since `Mochi.page` runs the `handle` chain (Mochi.ts:728). Both probes are unauthenticated: `fetch(base + '/')` at line 81 would get 401, `res?.ok` is false for all 60 iterations, `server.exitCode` stays null so the early-throw at 86-88 never fires, and after 30s the script reports `server never answered on http://127.0.0.1:PORT within 30s` (line 94) — a diagnosis that points at packaging rather than auth. Line 99-104 likewise reports 'the packed tarball is not serving static assets' for a 401 on `/sounds/done.wav`. One correction to the severity framing: I checked .github/workflows/release.yml and it never sets `BASIC_AUTH_PASSWORD` for the publish job, so the claim that 'a release is blocked' is currently hypothetical in CI — today the trigger is a developer shell (or `.env`/direnv) that exports it, or a future CI change. That makes it a latent robustness/diagnostics bug rather than a live breakage, which matches the assigned BUG severity. The secondary point about `PUBLIC_ORIGIN`/`TRUSTED_ORIGINS` leaking into the child is factually true (both are read in config.server.ts:94-98 and fed to Mochi's CSRF layer) though harmless for these GET-only probes. The recommended fix — explicitly blanking these vars or building the child env from an allowlist, plus treating 401 distinctly in the wait loop — is correct and cheap.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
