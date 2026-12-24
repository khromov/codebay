# [BUG] writeContainerFile failures for output-style files are discarded, then outputStyle is pointed at the missing file

**File:** [`src/container-injections/claude-output-style.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-output-style.ts#L61-L73) (lines 61, 62, 69, 73)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-unchecked-error`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

The loop awaits writeContainerFile() but ignores the returned { ok, error } (contrast claude-statusline.ts:70-75, which does `if (!wrote.ok) return wrote;`, and claude-code-skills.ts:208, which counts failures). execInContainer refuses any payload above EXEC_STDIN_MAX_BYTES (127 KiB) because the stdin carrier is a single env var, so a custom output-style markdown file larger than that — or any write failure (read-only fs, bad perms, chmod failure under `set -e`) — is silently dropped. apply() then unconditionally merges `{ outputStyle: style }` into the container's settings.json and logs '✓ Claude output style configured in container', leaving Claude Code in the container referring to a style definition that was never written. check() compounds it: it only compares the settings.json value against the expected name and never verifies the style files landed, so the health row reports green for a broken configuration.

## Recommendation

Collect the per-file results, log each failure with its error (as claude-code-skills does), and either skip the settings.json merge or log a clear warning when the style's own definition file failed to write. Consider the 90_000-byte pre-check claude-code-skills uses so an oversized file is reported rather than rejected deep in execInContainer.

## Revalidation

**Verdict:** true-positive

Accurate as written. At claude-output-style.ts:61-67 the loop `await`s `writeContainerFile` and discards the returned `{ ok, error }`; execution then falls through to L69's unconditional `mergeClaudeSettings(target, { outputStyle: style })` and L71-74 logs '✓ Claude output style configured in container' based solely on the merge result. I confirmed the contrast the finding cites: claude-statusline.ts:70-75 does `if (!wrote.ok) return wrote;` for its `statusline.sh` write, and claude-code-skills.ts:208-211 counts and reports failures, so the omission here is inconsistent with the module's siblings. The write can genuinely fail: `execInContainer` refuses any payload over `EXEC_STDIN_MAX_BYTES` (130,048 bytes; exec.server.ts:92-98) and returns `ok: false`, and `writeFileScript`'s `set -e` means a read-only filesystem, a bad parent dir, or a failed `chmod` also yields a non-zero exit — all silently swallowed. The result is that when the resolved style is a custom one, Claude Code in the container is pointed at a style definition that was never written, and `check()` (L77-82) compounds it by comparing only the settings.json `outputStyle` value against the expected name, never probing that the definition file landed, so the health row reports green on a broken configuration. Severity is correctly BUG rather than a security issue: the realistic consequence is Claude Code falling back to its default style plus a misleading success log and health row, and the common case (a built-in style name, with small or no custom files) is unaffected. The recommended fix — collect per-file results, log each error, and skip or warn on the settings merge when the selected style's own file failed — is the right shape and matches what the two sibling injections already do.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-21)
