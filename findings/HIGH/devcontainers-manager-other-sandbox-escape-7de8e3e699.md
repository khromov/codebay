# [HIGH] Project-supplied `mounts`, `runArgs`, `features` and `${localEnv:*}` pass through the merge, so a repo can mount host paths or exfiltrate the manager's env

**File:** [`src/lib/devcontainer.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/devcontainer.server.ts#L659-L705) (lines 659, 683, 705)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `other-sandbox-escape`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The merge preserves everything the project declared: `runArgs` is unioned rather than filtered (L683-685), `features` keys are spread in (L659-671), and `mounts` is re-rendered only to drop Codebay's own claude-restore entry — "the project's own mounts — string or object form — pass through untouched" (L703-712). The devcontainer CLI additionally resolves `${localEnv:VAR}`/`${env:VAR}` from its own process environment (`case "env": case "localEnv": return Rb(e,A.env,...)` in the CLI bundle), and devcontainerUpEnv()/dockerEnv() hand it the manager's complete `process.env` (config.server.ts L132-134).

So a repo cloned at the operator's (or an agent's) request can ship:
- `"runArgs": ["--privileged", "-v", "/:/host"]` or `"mounts": ["source=/var/run/docker.sock,target=/var/run/docker.sock,type=bind"]` → trivial container escape to the host daemon;
- `"mounts": ["source=${localEnv:HOME}/.ssh,target=/keys,type=bind"]` → the operator's SSH/AWS/GPG material inside the container the repo author's code runs in;
- `"containerEnv": {"X": "${localEnv:BASIC_AUTH_PASSWORD}"}` → the app password (and CODEBAY_GITHUB_TOKEN / CODEBAY_CLAUDE_CODE_TOKEN) handed to the container, which can then authenticate to the manager API and chain into the initializeCommand RCE above;
- `"features": {"ghcr.io/devcontainers/features/docker-outside-of-docker:1": {}}` → the host daemon again.

Codebay's own threat model states "the container is the trust boundary"; these keys dissolve it, and the merged config Codebay writes is what makes them effective.

## Recommendation

Filter the merge input: reject or strip `mounts`/`workspaceMount`, dangerous `runArgs` (`--privileged`, `--cap-add`, `--security-opt`, `-v`/`--mount`, `--network=host`, `--pid=host`, `--userns`), and non-allowlisted feature sources, unless the source has been explicitly trusted. Strip `${localEnv:}`/`${env:}` references from the merged config, and spawn the CLI with a minimal allowlisted env rather than the manager's full `process.env`.

## Revalidation

**Verdict:** true-positive

Each of the four sub-claims checks out against the current source. (1) `runArgs`: L683-685 builds `new Set(config.runArgs)` and only ADDS `--add-host=host.docker.internal:host-gateway`; nothing is removed, so `--privileged` / `-v /:/host` / `--cap-add` survive into `docker run`. (2) `mounts`: L704-712 filters only `isClaudeRestoreMount` entries and re-appends Codebay's own; the comment at L703 states outright that 'the project's own mounts — string or object form — pass through untouched'. (3) `features`: L659-671 spreads `...(config.features ?? {})` first, so an arbitrary OCI feature ref is installed (root, build time). (4) `${localEnv:*}`: I traced the CLI's substituter — `bo(e, A)` builds the context with `env: e.env` and `Y_` maps `case "env": case "localEnv": return Rb(e, A.env, ...)`, reading the CLI process's own environment. `devcontainerUp` passes `env: devcontainerUpEnv()` (L1050), which is `{DOCKER_BUILDKIT, COMPOSE_DOCKER_CLI_BUILD, ...dockerEnv()}`, and `dockerEnv()` returns the manager's full `process.env` verbatim (config.server.ts:132-134). The merge also preserves the project's own `containerEnv` keys (L694-699 only overlays the user's configured names), so `"containerEnv": {"X": "${localEnv:BASIC_AUTH_PASSWORD}"}` lands in the container — which then authenticates to the manager API and chains into F1. I confirmed there is no allow/deny-list of config keys anywhere (only `stripLegacyInjections`, which deletes Codebay's own stale keys). This is a distinct primitive from F1 (container escape + host-env exfiltration vs. pre-container host execution), at different lines, with a different fix, so it is not a duplicate. HIGH is correct.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
