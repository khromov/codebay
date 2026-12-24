# [BUG] Early-exit guard and final success gate resolve `claude` on root's PATH, not the consumer's

**File:** [`src/container-injections/claude-code-install.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-code-install.ts#L18-L41) (lines 18, 41)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** low  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

The injection deliberately execs as root (`{ containerId: target.containerId }` with no remoteUser, L58-61), but its consumer is the terminal launcher running as the remote user's login shell. The script's two decision points evaluate `claude` in root's context: the early exit `if command -v claude >/dev/null 2>&1; then exit 0; fi` (L18) and the final success gate `command -v claude >/dev/null 2>&1 || [ -x "$h/.local/bin/claude" ]` (L41).

This contradicts the module's own docblock (L14-15): "Success is judged by `claude --version` (as the user), not `command -v claude`, so a stranded binary the wrapper still resolves falls through to the standalone installer instead of passing." That user-context verification is implemented only for the npm branch, via `run_as 'claude --version'` (L28) -- strong evidence the author considered root-context resolution insufficient. The comment at L25-27 describes exactly this failure mode for the npm global bin ("a bare `command -v` would miss an install that just succeeded -- and so would the terminal launcher") but applies the fix only there.

Divergence requires a `claude` reachable from root's PATH but not the remote user's -- e.g. an image that extends PATH in /root/.bashrc or via a root-scoped NPM_CONFIG_PREFIX. On such an image L18 exits 0 and the terminal opens a bare shell, which is precisely the outcome L48-49 says this injection exists to prevent. Confidence is low because the `ln -sf ... /usr/local/bin/claude` fallbacks (L27, L40) make the symlink global in the common case, shrinking the window considerably.

## Recommendation

Resolve `u`/`h` and define `run_as` before the early exit, then gate both decisions in the consumer's context: replace L18 with `if run_as 'claude --version >/dev/null 2>&1'; then exit 0; fi` and L41 with the same `run_as` check (keeping `[ -x "$h/.local/bin/claude" ]` as the fallback), so both agree with the npm branch and with the docblock.

## Revalidation

**Verdict:** true-positive

I can raise the author's 'low' confidence to confirmed, because the repo itself documents the exact divergence. The facts hold: apply() (L58-61) passes `{ containerId: target.containerId }` with no remoteUser, which exec.server.ts L89 resolves to `User: 'root'`, yet the consumer is launchClaude (devcontainer.server.ts L212-223), which runs `command -v claude` in the remote user's shell and otherwise prints 'claude is not installed in this container' and drops to `exec "$SHELL" -l`. The script's two decision points — L18's early exit and L41's final gate — evaluate `claude` in root's context, while the npm branch alone gets the user-context verification `run_as 'claude --version'` (L28), and the docblock at L14-15 states the user-context probe is the intended standard ('a stranded binary the wrapper still resolves falls through to the standalone installer instead of passing'). So the implementation contradicts its own stated invariant. The concrete trigger is the one AGENTS.md itself warns about: Claude Code 2.x's npm postinstall drops the native binary into the *invoking* user's HOME, so a project image built with `RUN npm install -g @anthropic-ai/claude-code` as root ends up with a resolvable world-readable wrapper at /usr/local/bin/claude pointing at a binary under /root (mode 0700). Root's `command -v claude` passes at L18, the injection exits 0, and the remote user either cannot stat the target through /root or execs the wrapper and fails with EACCES — precisely the bare-shell outcome L46-49 says this injection exists to prevent, and precisely what `run_as 'claude --version'` would have caught. A root-scoped PATH addition (e.g. /root/.local/bin via root's ~/.profile) is a second, narrower path. I agree with the author that the `ln -sf … /usr/local/bin/claude` fallbacks at L27 and L40 make the common case global and shrink the window, and note that L41 is the lower-risk of the two (the standalone branch resolves `h` from getent, so `[ -x "$h/.local/bin/claude" ]` is usually right) — the real defect is L18. BUG is correct: a narrow trigger, non-security, and a degraded rather than broken sandbox.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-21)
