# [MEDIUM] Auth gate fails open when BASIC_AUTH_PASSWORD is unset, while shipped artifacts default to HOST=0.0.0.0

**File:** [`bin/codebay.ts`](https://github.com/khromov/codebay/blob/deepsec/bin/codebay.ts#L48-L63) (lines 48, 62, 63)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

This file is the `bunx codebay` entry point and its own help text (L48) tells operators that BASIC_AUTH_PASSWORD is "required for 0.0.0.0". Nothing enforces that. `basicAuth` (src/lib/auth.server.ts:101) short-circuits with `if (!BASIC_AUTH_PASSWORD) return resolve(event);`, and `wsUpgradeAllowed` (auth.server.ts:53) likewise returns true, so an empty/unset password disables the single global gate for the UI, every /api/ route, and every proxied code-server. src/index.ts:24-28 detects the dangerous combination (non-loopback HOST + no password) and only calls `console.warn` — it does not refuse to boot.

The insecure combination is the default on two of the three shipped distribution channels, not an exotic misconfiguration: (a) the GHCR image bakes `ENV HOST=0.0.0.0` into the Dockerfile (needed because containers reach the attention bridge via host.docker.internal), so `docker run -p 6969:6969 ghcr.io/khromov/codebay` with no `-e BASIC_AUTH_PASSWORD` yields an unauthenticated listener on every interface; and (b) package.json's `dev` script sets `HOST=0.0.0.0` with no password. Only docker-compose.yml enforces it, via `${BASIC_AUTH_PASSWORD:?set BASIC_AUTH_PASSWORD}` — a plain `docker run` bypasses that guard entirely.

What an unauthenticated network peer gets is the whole control plane, not just a dashboard: POST /api/instances copies any absolute host path into DATA_DIR, /api/browse enumerates arbitrary host directories, and container exec runs commands inside containers into which the operator's `gh auth token`, ~/.claude credentials, and custom env secrets have already been injected. In the documented DooD deployment the process is root with /var/run/docker.sock mounted and `--network host`, so this is effectively unauthenticated host RCE. Note the CSRF header check at auth.server.ts:93-99 still runs with no password, but it only blocks a *browser* drive-by; it is trivially satisfied by any direct client (curl sends `x-codebay-request` on request).

## Recommendation

Fail closed instead of warning: in src/index.ts, when HOST is not 127.0.0.1/localhost and BASIC_AUTH_PASSWORD is empty, print the error and `process.exit(1)` (same pattern already used for the DATA_DIR lock at index.ts:36-41), with an explicit opt-out such as CODEBAY_ALLOW_INSECURE_BIND=1 for the loopback-only/dev case. Additionally, have the container entrypoint refuse to start without a password since the image hardcodes HOST=0.0.0.0, and change the `dev` script to bind 127.0.0.1 unless a password is set.

## Revalidation

**Verdict:** true-positive

All factual claims verified. `BASIC_AUTH_PASSWORD = process.env.BASIC_AUTH_PASSWORD || ''` (config.server.ts:79); `basicAuth` returns `resolve(event)` unconditionally when it is empty (auth.server.ts:101) and `wsUpgradeAllowed` returns true (line 53), so an unset password disables the single gate for the UI, every `/api/` route, and every proxied code-server/ttyd. `src/index.ts:24-28` detects non-loopback HOST plus no password and only `console.warn`s — it does not exit, unlike the DATA_DIR lock immediately below it at 31-42, which does `process.exit(1)`. bin/codebay.ts:48 documents 'required for 0.0.0.0' and enforces nothing (its only logic is the DATA_DIR absolutization at 58-60 and the chdir at 62). The insecure combination is a shipped default on two channels: the Dockerfile bakes `ENV HOST=0.0.0.0` and `USER root` with `CMD bun run start` and no password check, while only docker-compose.yml enforces it via `${BASIC_AUTH_PASSWORD:?…}`; and package.json's `dev` script sets `HOST=0.0.0.0` with no password. The plain-`docker run` path is not hypothetical — .github/workflows/publish-docker.yml's own smoke test runs `docker run -d -e HOST=0.0.0.0 -p 6969:6969 codebay:ci` with no password, and the README has no 'Run with Docker' section at all (the Dockerfile's comment points at one that does not exist), so a user pulling from GHCR has only the compose file to guide them. The blast radius claim holds: past the gate, `POST /api/instances` copies any absolute host path, `/api/browse` enumerates host directories, and container exec reaches containers already holding the operator's `gh` token and `~/.claude` credentials — with the DooD recipe that is root plus the host Docker socket. The finding is also right that the surviving `x-codebay-request` check only stops browser drive-bys, not a direct client that simply sets the header. This is an insecure-default/fail-open hardening gap rather than an attacker-controlled bug, and it is documented and warned about, so MEDIUM is the right tier; I am not raising it.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-30)
