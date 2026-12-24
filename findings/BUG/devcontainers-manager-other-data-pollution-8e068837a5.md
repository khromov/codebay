# [BUG] writeTerminalTask rewrites a tracked .vscode/tasks.json, so the Codebay task can be committed and pushed

**File:** [`src/lib/devcontainer.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/devcontainer.server.ts#L125-L1000) (lines 125, 997, 1000)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-data-pollution`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

writeTerminalTask (L974-1001) parses the project's `.vscode/tasks.json` as JSONC and rewrites it as plain JSON with Codebay's `Terminal` task appended. MANAGER_GIT_EXCLUDES lists `/.vscode/tasks.json` (L125), but `.git/info/exclude` has no effect on files git already tracks — and many repos track tasks.json. The instance's `git status` therefore shows it modified (comments and formatting destroyed, plus a Codebay-specific task), and the MCP `git_push` path (`git add -A && git commit`, sandbox-ops.server.ts L213) will commit and push that mangled file into the user's branch or PR.

## Recommendation

Either skip the rewrite when the file is tracked (`isTrackedFile` already exists in git.server.ts) and fall back to a Codebay-owned task file, or restore the original content after the boot, or write the task into a path git does not track (e.g. the user-data dir) the way code-server-settings.json is handled.

## Revalidation

**Verdict:** true-positive

Verified end to end. `writeTerminalTask` (L974-1001) is called unconditionally on the IDE branch of every `writeOverrideConfig` (L728), reads an existing `.vscode/tasks.json` through `stripJsonc`, and rewrites it with `JSON.stringify(config, null, 2)` — destroying comments and formatting and appending Codebay's `Terminal` task. `MANAGER_GIT_EXCLUDES` does list `/.vscode/tasks.json` (L125), but `.git/info/exclude` has no effect on files git already tracks, and tracking `.vscode/tasks.json` is common. So the instance's `git status` shows it modified, `git_diff` reports it, and `gitPush`'s `git add -A && git commit -m ...` (sandbox-ops.server.ts:213) commits and pushes the mangled file onto the user's branch or PR. I confirmed there is no mitigation: `grep` for `tasks.json` shows no tracked-file probe, no restore step, and no post-boot cleanup, even though `isTrackedFile`/`restoreTrackedFile` already exist in git.server.ts and are used for exactly this purpose by `restoreCanonicalConfig`. Note the asymmetry the finding points out is real: the project's own `devcontainer.json` is deliberately never modified (that is the entire reason the merged config moved to a sibling file), while `tasks.json` is still rewritten in place. This is a correctness / data-pollution defect rather than a security issue, so BUG is the right severity.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
