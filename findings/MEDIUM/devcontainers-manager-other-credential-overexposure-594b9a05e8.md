# [MEDIUM] Every configured GitHub host's token is injected into every sandbox, unconditionally

**File:** [`src/container-injections/github-credentials.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/github-credentials.ts#L96-L156) (lines 96, 130, 156)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-credential-overexposure`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

readAllGhCredentials() unions GH_HOST with *every* host found in the operator's ~/.config/gh/hosts.yml (L94-106) and injectGhCredentials() writes all of their oauth_tokens into a single ~/.config/gh/hosts.yml inside the container, then runs `gh auth setup-git` for each host so git itself is wired to them (L112-139). apply() runs for every instance: the registry in src/lib/injections.server.ts gates it on nothing, and there is no option key that can disable it (the only `gh`-related settings are manual_github_token / manual_tokens_enabled, which *add* a token). The scope is therefore independent of what the sandbox is actually for.

Attack scenario: the operator (or an MCP agent calling create_sandbox, since /mcp is token-authed and holds no origin restriction) creates a sandbox from an untrusted Git URL. That repo controls its own devcontainer.json, so its `postCreateCommand`/features/Dockerfile execute inside the container during boot, and Claude subsequently runs there with bypassed permissions and auto-approved project MCP servers (claude-trust.ts sets bypassPermissionsModeAccepted + enableAllProjectMcpServers). Any of those reads ~/.config/gh/hosts.yml and exfiltrates not just a github.com token but every GitHub Enterprise token the operator holds — corporate instances with no relationship to the repo being sandboxed. The repo's own code only ever needed (at most) the credential for its own remote; cloneRepo() in src/lib/git.server.ts already demonstrates that narrower pattern by scoping the extraheader to `https://<parsed.host>/`.

This is a blast-radius issue rather than the documented 'containers hold the operator's credentials' trade: the enterprise-host tokens are injected into containers that provably have no use for them.

## Recommendation

Inject only the credential for the instance's own remote host (derive it from parseRepoUrl(row.source_path).host, falling back to github.com for local-folder sources), or gate extra hosts behind an explicit allowlist setting. Add a global/per-instance opt-out for the gh injection the way host_env_vars_enabled gates host env vars, and prefer a short-lived fine-grained token (e.g. a GitHub App installation token minted per instance) over the operator's full-scope CLI token.

## Revalidation

**Verdict:** true-positive

Every factual claim holds. `readAllGhCredentials` (L94-106) builds `hosts = [...new Set([GH_HOST, ...configured])]` from `parseGhHosts` over the operator's whole `hosts.yml`, resolves a token per host via `gh auth token --hostname <host>`, and `injectGhCredentials` (L112-139) concatenates all of them into one `~/.config/gh/hosts.yml` in the container plus a `gh auth setup-git --hostname <host>` per host, so git itself is wired to each. I checked the registry: `githubCredentials` sits in stage 3 of `buildStages` (injections.server.ts:84) with no `modes` filter and no `getOption` gate — the only option keys in this module (`manual_tokens_enabled`, `manual_github_token`) *add* a token, and `advanced_serial_injections` only changes ordering, so there is genuinely no opt-out. The injection is also instance-agnostic: nothing consults `row.source_path`, even though `cloneRepo` (git.server.ts:66-71) already demonstrates the narrow pattern by scoping the extraheader to `https://<parsed.host>/`. The concrete attack is real: the sandboxed repo controls its own `devcontainer.json` (features, Dockerfile, postCreateCommand) and Claude runs there with `bypassPermissionsModeAccepted` + `enableAllProjectMcpServers`, so any of them reads `~/.config/gh/hosts.yml` and exfiltrates GitHub Enterprise tokens for corporate hosts that have no relationship to the repo being sandboxed. I weighed the documented trade carefully — the README only says containers run 'with your GitHub and Claude credentials', and the threat model's own 'known false-positives' list covers the *existence* of credential injection, not its scope — and the comment at git.server.ts:65 shows the multi-host behaviour was chosen for Enterprise clone support, so there is a functional rationale a maintainer may legitimately accept. Still, the incremental exposure (every GHES token the operator holds, in every container, for every source) is beyond what the sandbox needs and the fix the finding proposes is cheap, so I score it as a real least-privilege/blast-radius defect rather than a restatement of design.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
