# devcontainers-manager

Package name is `codebay`; the repo directory is `devcontainers-manager`. Both names appear in code and docs.

## What this codebase does

- Bun-only SSR Svelte app (Mochi framework, `mochi-framework`) that spins up isolated devcontainers from a local host folder or a Git repo URL and publishes a browser IDE (`code-server`) or terminal (`ttyd`) per instance.
- `src/index.ts` boots `Mochi.serve` with the route table in `src/routes.ts`. Routes are `Mochi.page` (SSR + form actions), `Mochi.api` (JSON), or `Mochi.ws`; pages SSR thin and hydrate live data over WebSockets.
- `src/lib/instances.server.ts` owns the lifecycle: copy/clone the workspace → `writeOverrideConfig` merges a Codebay-owned `devcontainer.json` → spawn `devcontainer up` → run post-up "container injections" that plant host credentials, hooks and config inside the container.
- Docker Engine access goes through dockerode (`docker-client.server.ts`, socket resolved from `DOCKER_HOST` or `docker context inspect`). All in-container command execution funnels through `execInContainer` (`bash -lc`, secrets smuggled via a private exec env var rebound to `$CODEBAY_STDIN`, argv for paths).
- A reverse proxy (`proxy.server.ts`) serves each instance's code-server same-origin under `/p/:id/`, HTTP plus a WebSocket relay, so the container's own port never needs to be exposed.
- An MCP control plane (`src/mcp/`) exposes ~20 agent tools that create sandboxes, exec commands, read/write workspace files, push branches, open PRs, and drive non-interactive `claude -p` runs (`agent-runs.server.ts`) as detached in-container processes polled from a host timer.
- State: `bun:sqlite` at `<DATA_DIR>/app.sqlite` (`instances`, `agent_runs`, `port_forwards`, `options`), workspace copies and Claude transcript mirrors under `<DATA_DIR>/instances/<id>/`, a flat log archive in `<DATA_DIR>/logs/` that outlives instance deletion.
- Ships as `bunx codebay` (`bin/codebay.ts` chdirs to the package root), as a GHCR image that drives the **host** daemon Docker-out-of-Docker (`--network host`, runs as root, same-path `DATA_DIR` bind mount), or from source.

## Auth shape

- `basicAuth` (`src/lib/auth.server.ts`) is the one global gate: HTTP Basic, single password from `BASIC_AUTH_PASSWORD`, user defaults to `admin`. **The gate is disabled entirely when that env var is unset or empty** — the default for local use, warned about at boot only.
- CSRF: a custom `x-codebay-request` header is required on mutating `/api/` requests and is enforced even with no password set; Mochi's own origin check runs against `PUBLIC_ORIGIN` / `TRUSTED_ORIGINS`.
- `tokenAuthenticated()` exempts `/api/bridge/*` and `/mcp` from both Basic Auth and the CSRF filter. Those authenticate with their own secrets: a per-instance `bridge_token` sent as `X-Bridge-Token`, and the MCP `Authorization: Bearer` token (`mcp-auth.server.ts`, minted on enable, off by default).
- Mochi's `handle` middleware does not wrap `Mochi.ws` routes, so `/api/stream` and `/api/instances/:id/logs` call `wsUpgradeAllowed()` (same-origin `Origin`-vs-`Host` plus Basic) inside their own `upgrade` callbacks. The `/p/:id/*` proxy is an ordinary route and does pass through `basicAuth`, with an extra `wsOriginOk` check on upgrades.
- Every secret comparison uses `timingSafeEqualStr` (`crypto.server.ts`: SHA-256 both sides, then a non-short-circuiting compare).
- Outbound hygiene: `sanitizeInstance` strips `bridge_token` from every row that reaches a client, `redactSecrets` masks custom env values in boot logs, and the Settings page sends only presence flags for tokens — except `mcpToken`, which is sent deliberately.

## Threat model

- The product *is* a remote code-execution service: anything past the gate can run arbitrary commands inside containers that already hold the operator's GitHub and Claude credentials. Review should concentrate on **who gets past the gate**, not on the existence of exec.
- Highest-value regressions: a mutating route that escapes the `/api/` CSRF-header check, a new entry in `tokenAuthenticated()`, a `Mochi.ws` route added without `wsUpgradeAllowed`, or `HOST=0.0.0.0` shipped without a password.
- Host-side reach from authenticated requests: `/api/browse` enumerates arbitrary host directories and persists the last one; `createInstance` copies any absolute host path into `DATA_DIR`; the Docker socket is effectively full host control (root in the DooD image).
- Credential flow to watch: host keychain / `gh auth token` / `~/.claude` credentials and `options`-table plaintext tokens are injected into containers as files or `containerEnv`; Claude transcripts are mirrored back onto the host.
- Container → host ingress is narrow and worth close reading: the attention bridge (`/api/bridge/attention`) and the upload inbox. The bridge is unauthenticated apart from `bridge_token` and is reached via `host.docker.internal`.
- Injection classes that actually apply: shell construction in the exec/injection layer, path traversal in upload names and container file paths, run/instance ids used as host path fragments, and the proxy's ability to reach arbitrary loopback ports.

## Project-specific patterns to flag

- A state-mutating route in `src/routes.ts` that does not sit under `/api/` with a `POST`/`DELETE` method (losing the `x-codebay-request` guard), or any growth of `tokenAuthenticated()`'s exemption list.
- `Mochi.ws({...})` whose `upgrade` omits `wsUpgradeAllowed(req)`, or a proxy upgrade path that skips `wsOriginOk`.
- Container scripts built by interpolating request data into the `script` string instead of riding `execInContainer`'s `stdin`/`args` channels, or shell values not wrapped in `shellSingleQuote`. Note `container-files.server.ts` interpolates `ContainerFile.dir`/`name` verbatim and explicitly requires literal, trusted callers.
- Host filesystem writes derived from request data that bypass `safeUploadName` (rejects anything `basename()` had to change), `openUnique` (`wx`, refuses to follow symlinks), or the `resolve(...).startsWith(inbox + sep)` belt-and-braces check.
- Instance or run ids used as path fragments without first resolving them through `getInstance` / `getRun`, and raw SQL that bypasses the `UPDATABLE_COLUMNS` / `UPDATABLE_RUN_COLUMNS` allow-lists.
- Anything that lets `bridge_token`, `manual_github_token`, `manual_claude_code_token`, `custom_endpoint_token`, or custom env values reach a response, a log line, argv, or the merged devcontainer config without redaction — `appendLog`'s `redactSecrets` and `sanitizeInstance` are the chokepoints.

## Known false-positives

- Missing Basic Auth / CSRF on `/api/bridge/attention` and `/mcp` is intentional and documented; both verify their own tokens in constant time. `/mcp` returning 404 while disabled is deliberate concealment, not a routing bug.
- `atob` on the Basic header and base64 in `sandbox-ops.server.ts` / `log-capture.server.ts` / `container-files.server.ts` are framing for a trimmed, demuxed text stream — not encryption or an encoding weakness.
- MCP-driven runs intentionally use full-autonomy permission flags and export `IS_SANDBOX=1` under uid 0; the container is the trust boundary, and the README states the token's blast radius.
- `proxyHttp` deleting the `authorization` header before forwarding is correct (code-server runs `--auth none` behind the gate); keeping `cookie` is also deliberate.
- Plaintext tokens in the `options` table and `mcpToken` in the Settings SSR props are accepted trade-offs for a single-user local tool whose token a human must copy.
- `db.query(\`UPDATE ... ${sets.join(', ')}\`)` is safe: the fragments come from fixed `as const` column tuples and all values are bound parameters.
- `globalThis.__codebay*` pinning (DB handle, hub, health, registry, dockerode client) and the single `docker context inspect` shell-out are deliberate hot-reload / socket-discovery measures, not leaked state or an injection sink.
- The bridge route's `console.log` lines print an instance id, a state string and a boolean only; the request logger drops token-authenticated paths wholesale so tokens never reach logs.
