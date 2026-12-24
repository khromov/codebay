# [MEDIUM] Host GitHub credential forwarded as an Authorization header to a host taken from the request

**File:** [`src/lib/git.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/git.server.ts#L66-L70) (lines 66, 68, 70)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `secrets-exposure`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`cloneRepo` keys credential lookup on the host parsed out of the caller-supplied repo URL (`readGhToken(parsed.host)`, L66) and, on a hit, installs `http.https://<host>/.extraheader: Authorization: Basic …` for the clone (L68-71). There is no allowlist on `parsed.host` — `parseRepoUrl` accepts any `url.hostname`. For `host === 'github.com'` the lookup is safely scoped to the operator's own token, but for every other host it shells out to `gh auth token --hostname <host>` (container-injections/github-credentials.ts:37), and `gh` resolves a non-github.com hostname against the `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN` environment variables. So if the manager process has either set — plausible for anyone using GitHub Enterprise — then creating an instance from `https://attacker.example/a/b.git` sends that enterprise token to attacker.example in an Authorization header. The requester is already authenticated, so this is not a privilege boundary on its own; what makes it worth fixing is that `create_sandbox` is an MCP tool, so a prompt-injected agent can be steered into naming the host, turning a reachable-but-harmless clone into credential exfiltration. (Note the scanner's other hits on this file are false positives: both `Bun.spawn` calls pass an argv array with no shell, `--branch`'s value is consumed positionally by git's option parser so it cannot inject a flag, `cloneUrl` is always rewritten to `https://`, and the base64 at L68 is Basic-auth framing, not a weak cipher.)

## Recommendation

Only attach credentials to hosts the operator has explicitly configured: resolve the candidate host against the gh `hosts.yml` host list (`readGhHosts()`, already implemented) plus `github.com`, and skip the extraheader entirely for anything else. Have `readGhToken` refuse to consult env-var fallbacks for a host that is not in that set, and surface 'cloning unauthenticated' in the boot log so the behaviour is visible.

## Revalidation

**Verdict:** true-positive

I traced the full path and confirmed every link. `createInstance` (instances.server.ts:662) accepts any URL `parseRepoUrl` recognises — `repo-url.ts` takes `url.hostname` verbatim with no allowlist — and normalises it to `https://<host>/<owner>/<repo>.git`; `boot()` then calls `cloneRepo(row.source_path, …)` (instances.server.ts:407), which keys credential lookup on that host (`readGhToken(parsed.host)`, git.server.ts:66). `readGhToken` scopes only the `github.com` manual/env overrides (github-credentials.ts:32-36) and otherwise shells out to `gh auth token --hostname <host>` via `spawnCapture`, which passes no `env` option, so the child inherits `process.env`. I verified gh's behaviour from two independent sources rather than assuming: `gh help environment` on this machine states that `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` are used 'when a command targets a GitHub Enterprise Server host' (i.e. anything not github.com/*.ghe.com), and go-gh's `tokenForHost` takes the enterprise env branch for any host outside github.com/tenancy/localhost *before* consulting the config, with no check that the host is configured; cli/cli's `AuthConfig.ActiveToken` calls `ghauth.TokenFromEnvOrConfig(hostname)` first, so `gh auth token --hostname unknown.example` prints the env token and exits 0. git then sends `http.https://<host>/.extraheader: Authorization: Basic base64(x-access-token:TOKEN)` on the very first request to the attacker host (that config key matches the clone URL), so the token leaves the machine before any auth challenge. Two things keep this at MEDIUM rather than higher: it requires one of those two enterprise env vars to be exported into the manager process, and the requester is already past the gate. Two things keep it from being a false positive: that env-only enterprise token is *not* otherwise reachable by a post-gate attacker (the github-credentials injection enumerates `hosts.yml`, so an env-only token is never planted in a container), and `create_sandbox` is an MCP tool, so a prompt-injected agent can choose the host. I also checked the subdomain angle — gh normalises `*.github.com` to `github.com`, but those names resolve to GitHub, so the github.com token can't be redirected this way. The finding's dismissal of the scanner's sibling hits (argv arrays, positional `--branch`, https-rewritten cloneUrl, base64-as-framing) is correct.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-14)
