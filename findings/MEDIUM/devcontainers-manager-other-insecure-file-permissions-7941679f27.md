# [MEDIUM] Secret files are created world-readable and only narrowed to 0600 afterwards

**File:** [`src/container-injections/claude-code-credentials.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-code-credentials.ts#L99-L103) (lines 99, 103)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-insecure-file-permissions`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

injectClaudeCredentials() writes the host's live Claude OAuth blob — access token *and* refresh token, straight from the Keychain or ~/.claude/.credentials.json — via writeContainerFile(claudeConfigFile('.credentials.json', '600'), creds) (L99-103). The shared script that call produces (writeFileScript, src/lib/container-files.server.ts:48-55) is `mkdir -p "$(dirname "$f")"; printf '%s' "$CODEBAY_STDIN" > "$f"; chmod ${mode} "$f"`. The redirect creates the file under the exec user's umask (0022 in the Debian/Ubuntu devcontainer base images, so mode 0644) and it is only narrowed to 0600 one command later, and `mkdir -p` leaves the containing ~/.claude at 0755. Any other UID resident in the container — a service user a devcontainer feature or compose sidecar started, e.g. postgres/www-data — can win that window with a tight open() loop or an inotify watch and read a durable refresh token that grants the operator's Anthropic account, not merely the sandbox.

The same create-then-chmod pattern applies to every secret this app stages: the GitHub hosts.yml (github-credentials.ts:133-137, which additionally runs its own `mkdir -p "$d"` leaving ~/.config/gh at 0755), the bridge token header (attention-hooks.ts:59-68) and the LiteLLM ANTHROPIC_AUTH_TOKEN env file (claude-code-custom.ts:71 via shellEnvFile, mode 600). The codebase already knows the correct idiom — claude-history.ts:14 wraps its copy in `umask 077`.

## Recommendation

Make the narrow mode the creation mode rather than a follow-up: prefix writeFileScript with `umask 077` (and chmod the parent dir) when a mode tighter than 0644 is requested, or pre-create with `install -m "$mode" /dev/null "$f"` before the redirect. Creating ~/.claude and ~/.config/gh with 0700 would also close the residual directory-traversal exposure.

## Revalidation

**Verdict:** true-positive

I verified the exact sink. `writeContainerFile` (container-files.server.ts:101-108) renders `writeFileScript` (L48-55) as `set -e; h=$(eval echo ~$(id -un)); f="…"; mkdir -p "$(dirname "$f")"; printf '%s' "$CODEBAY_STDIN" > "$f"; chmod 600 "$f"` — the `>` redirect does create the file under the exec umask and the narrow mode is applied one command later, so the claim is mechanically exact. `execInContainer` runs it via dockerode `exec` with `Cmd: ['bash','-lc', …]`; a docker exec inherits the daemon's 0022 umask and neither Debian's nor Ubuntu's `/etc/profile` resets it, so the transient mode really is 0644, and `mkdir -p` leaves `~/.claude` at 0755 and therefore traversable/inotify-watchable by any other UID. The payload is the live `claudeAiOauth` blob including the refresh token (claude-code-credentials.ts:99-103, via `locateClaudeCredentials` reading the Keychain or `~/.claude/.credentials.json`), and I confirmed the identical pattern for `.bridge-header` (attention-hooks.ts:63-67), the gh `hosts.yml` (github-credentials.ts:133-137) and `installShellEnvFile` (container-files.server.ts:164-173) — while claude-history.ts:14 proves the repo already knows `umask 077`. Exploitation is reliable *if* its premise holds: an inotify watcher gets IN_CREATE immediately and an fd opened before the `chmod` stays readable afterwards. The premise is the limiting factor and the finding overstates it — a docker-compose sidecar is a separate container with its own mount namespace and cannot see the file at all, and root can read the 0600 file anyway, so the only actor that genuinely gains is a strictly lower-privileged UID (a feature-installed service account) already executing code in the same container, which usually arrived via a hostile repo that already had root during build/postCreate. So this is a genuine CWE-732/TOCTOU weakness and a correct, one-token hardening fix, but it is defense-in-depth inside an already-breached container rather than a boundary crossing; MEDIUM is the floor the severity enum allows and I'd treat it as the low end of it.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-02)
