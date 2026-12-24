# [MEDIUM] Auth gate is disabled by an empty password while HOST honours 0.0.0.0 — and the shipped `dev` script combines both

**File:** [`src/lib/config.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/config.server.ts#L79-L82) (lines 79, 82)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `missing-auth`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

BASIC_AUTH_PASSWORD defaults to `''` (L79) and auth.server.ts short-circuits the gate entirely on that value (`if (!BASIC_AUTH_PASSWORD) return resolve(event);`, L101), while HOST is taken verbatim from the environment (L82). Nothing refuses the dangerous combination — index.ts L21-28 only `console.warn`s and then binds anyway. Everything past the gate is remote code execution by design (exec_command/run_agent, `/api/browse` over the host filesystem, createInstance against any host path, the Docker socket), so an exposed no-password instance is unauthenticated host compromise for anyone on the network.

This is not hypothetical configuration advice: package.json's committed `dev` script is `MODE=development DISABLE_OPEN_BROWSER=1 DATA_DIR=./.codebay HOST=0.0.0.0 bun src/index.ts` — non-loopback bind, no password, and `/debug` additionally mounted. Anyone sharing the developer's network (coffee-shop Wi‑Fi, office LAN) gets full control while they work. The GHCR path is the one that does it correctly: docker-compose.yml hard-requires `BASIC_AUTH_PASSWORD:?`.

## Recommendation

Refuse to start (not warn) when the resolved bind address is non-loopback and BASIC_AUTH_PASSWORD is empty, with an explicit `CODEBAY_ALLOW_INSECURE_BIND=1` escape hatch for deliberate cases; and drop HOST=0.0.0.0 from the `dev` script (or pair it with a generated dev password printed at boot).

## Revalidation

**Verdict:** true-positive

Verified exactly as described. `BASIC_AUTH_PASSWORD` defaults to `''` (config.server.ts:79) and `basicAuth` short-circuits the whole gate on that value (`if (!BASIC_AUTH_PASSWORD) return resolve(event);`, auth.server.ts:101); `wsUpgradeAllowed` does the same (L53). `HOST` is taken verbatim from the env (config.server.ts:82) and `src/index.ts:21-28` only `console.warn`s the combination before binding anyway. I confirmed package.json:50 ships `"dev": "MODE=development DISABLE_OPEN_BROWSER=1 DATA_DIR=./.codebay HOST=0.0.0.0 bun src/index.ts"` — non-loopback bind, no password, and `/debug` additionally mounted by routes.ts:775-782. Everything past the gate is RCE by design (MCP exec/run tools, `/api/browse` over the host filesystem, `createInstance` against any absolute host path, and — per F1 — host code execution via a repo's `initializeCommand`), so an exposed no-password instance is unauthenticated host compromise for anyone on the LAN. The CSRF header check still runs with no password, but it is trivially satisfied by any non-browser client, so it is no defence here. The contrast the finding draws is accurate: `docker-compose.yml` hard-requires the password (`${BASIC_AUTH_PASSWORD:?set BASIC_AUTH_PASSWORD — HOST is 0.0.0.0}`) while the source path does not, and `bunx codebay` is safe only because HOST defaults to loopback. AGENTS.md does acknowledge this dev-script property, which argues against escalating it, but acknowledgement in a contributor doc is not enforcement. MEDIUM is appropriate.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-30)
