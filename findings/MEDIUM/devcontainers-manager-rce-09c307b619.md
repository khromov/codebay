# [MEDIUM] ContainerFile.dir/name are interpolated into a double-quoted bash string; two callers pass non-literal host filenames

**File:** [`src/lib/container-files.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/container-files.server.ts#L18-L156) (lines 18, 29, 52, 61, 139, 156)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `rce`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`filePath()` splices `file.dir` and `file.name` verbatim into `f="<dir>/<name>"` inside the scripts handed to `execInContainer` (`bash -lc`). Inside double quotes `$(...)` and backticks still expand, so any shell metacharacter in a name is command execution in the container. The interface comment requires "literal, trusted values only", and most callers comply — but two do not:

1. `claude-code-skills.ts:206` builds `claudeConfigFile(file.rel, …)` where `file.rel` is assembled from host `readdir` entry names under `~/.claude/skills/**` (claude-code-skills.ts:37-55). That tree includes Claude Code's claude.ai sync root, whose directory names come from `syncedSkillDir(entry.name)` (claude-code-skills.ts:85), which strips only `<>:"|?*\/` and trailing dots/spaces — `$`, backtick and parentheses pass through. A synced/shared skill named ``a$(curl …|sh)b`` therefore lands as a host directory name and is executed in *every* sandbox at every boot.
2. `claude-output-style.ts:64` builds `claudeConfigFile("output-styles/" + file.name)` from a host `readdir` of `~/.claude/output-styles` filtered only on `.endsWith('.md')`.

Impact is container-scoped (the injected command runs as the remote user, the same identity the sandbox already runs as), so this is not a privilege boundary crossing — but it is a code-execution sink fed by names the operator does not fully control, and it fires across all instances.

## Recommendation

Pass paths through `execInContainer`'s `args` channel (as `sandbox-ops.server.ts` already does for `read_file`/`write_file`) instead of the script body, or at minimum run every `dir`/`name` through `shellSingleQuote` and reject names matching /[^A-Za-z0-9._\/-]/ at the `claudeConfigFile` boundary.

## Revalidation

**Verdict:** true-positive

The sink is exactly as described: `filePath()` (container-files.server.ts:18) splices `dir` and `name` into `f="<dir>/<name>"` inside scripts handed to `execInContainer`, which runs `bash -lc` (exec.server.ts:101-113). Inside double quotes `$(…)`/backticks still expand, so the command substitution fires at assignment time in `readFileScript`, `writeFileScript`, `writeBase64FileScript`, `appendLinesScript`, `linesPresentScript` and `containerFileExists` alike — the interface comment at lines 5-6 ('literal, trusted values only') is the only guard, and `shellSingleQuote` is never applied to these fields. Both named callers violate it. (1) claude-code-skills.ts:206 passes `file.rel`, built by `posix.join` over host `readdir` entry names under the configured host Claude dir's `skills/**` (lines 37-55, 122-123); `posix.join` normalises separators but strips no shell metacharacter, and I confirmed `syncedSkillDir` (line 85-87) removes only `[<>:"|?*\/]` plus trailing dots/spaces, so `$`, backtick and parentheses survive. (2) claude-output-style.ts:61-66 passes `output-styles/${file.name}` from a `readdir` filtered only on `.endsWith('.md')`. I also confirmed `claudeCodeSkills` sits in stage 1 of the registry (injections.server.ts:73) with no opt-in setting, so it runs on every boot of every instance, and that the write path reaching `writeBase64FileScript` is unconditional for non-oversized files. Notably `code-server-dark.ts` validates its one dynamic `dir` against a `SAFE_PATH` regex before use, so the hazard is understood elsewhere in the same codebase. The finding is honest that this does not cross a privilege boundary (the command runs as the same remote user the sandbox already has), but the input is a filename the operator does not fully author — a claude.ai-synced/shared skill, a third-party skill cloned into `~/.claude/skills`, or any agent-written file — and it fires across all instances. Confirmed defect, MEDIUM is appropriate.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
