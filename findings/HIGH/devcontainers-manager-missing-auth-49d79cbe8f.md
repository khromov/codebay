# [HIGH] Image bakes HOST=0.0.0.0 while auth stays opt-in, exposing an unauthenticated root-level host-Docker control plane

**File:** [`Dockerfile`](https://github.com/khromov/codebay/blob/deepsec/Dockerfile#L45-L46) (lines 45, 46)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `missing-auth`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The application is secure-by-default: config.server.ts:82 pins HOST to 127.0.0.1 with the explicit comment 'Loopback by default so an instance with no password isn't exposed to the LAN', and config.server.ts:79 plus auth.server.ts:101 (`if (!BASIC_AUTH_PASSWORD) return resolve(event)`) disable the Basic Auth gate completely when the password env var is unset or empty. This Dockerfile overrides that invariant with an unconditional `ENV HOST=0.0.0.0` while adding no corresponding requirement for BASIC_AUTH_PASSWORD. src/index.ts:24-28 detects exactly this combination (non-loopback bind + no password) and only emits a console.warn, which is invisible to anyone running the container detached.

docker-compose.yml compensates with `${BASIC_AUTH_PASSWORD:?set BASIC_AUTH_PASSWORD — HOST is 0.0.0.0}`, but the image itself carries no such enforcement, and README.md documents no Docker recipe whatsoever (the Dockerfile's own L6 comment points at a 'Run with Docker' section in README.md that does not exist). The realistic path is therefore an operator pulling ghcr.io/khromov/codebay:latest and starting it with `docker run` / Portainer / a k8s manifest / a NAS app template. The project's own CI smoke test in .github/workflows/publish-docker.yml does exactly that: `docker run -d -e HOST=0.0.0.0 -p 6969:6969 codebay:ci` with no password.

Attack scenario: an operator runs the published image with the documented `-v /var/run/docker.sock:/var/run/docker.sock` mount but omits BASIC_AUTH_PASSWORD. The manager now listens on every interface with no authentication. Any host on the LAN (or the internet, if the port is forwarded) can call GET /api/browse to enumerate arbitrary host directories, POST /api/instances to copy any absolute host path into DATA_DIR and boot a container, and reach the exec surfaces — which, combined with `USER root` (L40) and the mounted daemon socket, is complete host takeover. The `x-codebay-request` CSRF header checked at auth.server.ts:93-99 provides no protection here: it exists only to stop cross-origin browser requests and is trivially set by any direct HTTP client. Those containers also already hold the operator's injected GitHub and Claude credentials.

## Recommendation

Remove `ENV HOST=0.0.0.0` from the image and let the application's loopback default stand, requiring operators to opt into a wider bind explicitly (compose already does this). Better still, make the condition fatal rather than advisory: turn the src/index.ts:24-28 warning into a `process.exit(1)` when HOST is non-loopback and BASIC_AUTH_PASSWORD is empty, or mint a random password on first boot, persist it next to the mochi-key in DATA_DIR, and print it at startup. Also add a documented 'Run with Docker' section to README.md (the Dockerfile already references one) that states the password requirement, and set a password in the publish-docker.yml smoke test so CI stops modelling the unsafe invocation.

## Revalidation

**Verdict:** true-positive

Every factual claim verifies. Dockerfile L45-47 unconditionally sets `ENV HOST=0.0.0.0` with no password requirement; config.server.ts:82 defaults HOST to 127.0.0.1 precisely so a password-less instance isn't LAN-exposed, and auth.server.ts:101 (`if (!BASIC_AUTH_PASSWORD) return resolve(event)`) disables the gate entirely when the env var is unset — the default, since config.server.ts:79 falls back to `''`. src/index.ts:24-28 detects the exact non-loopback + no-password combination and only `console.warn`s, which a detached `docker run` swallows. docker-compose.yml:12 does enforce it via `${BASIC_AUTH_PASSWORD:?...}`, but the image carries no such enforcement, and I confirmed README.md has no 'Run with Docker' section at all (headings are Quick start / Configuration / MCP server / Workspace uploads / Troubleshooting / Development / License) even though Dockerfile L6 points at one. .github/workflows/publish-docker.yml really does model the unsafe invocation: `docker run -d -e HOST=0.0.0.0 -p 6969:6969 codebay:ci` with no password. The exploit path is concrete: an operator who pulls ghcr.io/khromov/codebay and runs it with the socket mount but no password exposes an unauthenticated control plane on every interface — the `x-codebay-request` header at auth.server.ts:93-99 is trivially set by curl, and I confirmed `Mochi.api` routes with JSON bodies also skip Mochi's own origin check (csrf.ts:105 returns null for non-form content types). Past that, `USER root` (L40) plus the mounted daemon socket is host takeover. Partial mitigations I found: README's Configuration section does state the password is 'required if you bind beyond loopback with HOST=0.0.0.0', and HOST=0.0.0.0 is genuinely load-bearing for the DooD bridge (host.docker.internal → host-gateway), so the right fix is the finding's alternative — make the combination fatal — rather than removing the ENV. HIGH stands.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-23)
