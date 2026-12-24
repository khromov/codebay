# [MEDIUM] Host output-style filenames are interpolated verbatim into the container exec script

**File:** [`src/container-injections/claude-output-style.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-output-style.ts#L34-L64) (lines 34, 41, 64)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-command-injection`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

readHostOutputStyleFiles() lists the host Claude dir with readdir() and filters only on `.endsWith('.md')`, then apply() passes the raw entry name into claudeConfigFile(`output-styles/${file.name}`, '644'). container-files.server.ts explicitly documents the opposite contract for ContainerFile ('Every field is interpolated into a bash script, so callers must pass literal, trusted values only'), and writeFileScript() renders it as `f="${dir}/${name}"` — a DOUBLE-quoted bash string, where $(...), backticks and a closing " are all still live. A file named `x`id`.md` or `x";cmd;".md` in ~/.claude/output-styles therefore executes arbitrary commands inside the container on every boot and every rebuild, as the resolved remote user, in a container that already holds the operator's injected GitHub token and Claude credentials. The host directory is not attacker-controlled by default, but this converts a host *file-write-only* primitive (a sandboxed agent allowed to write files but not exec, a synced/shared directory reached via the `claude_config_dir` setting) into container code execution with credential access — the same sink exists in claude-code-skills.ts:206 via file.rel, where directory names can originate from claude.ai skill sync (syncedSkillDir() replaces only <>:"|?*\/ and leaves backticks, $ and ; intact). Secondary issue in the same function: readdir() is called without withFileTypes and the entry is then readFile()'d, so symlinks are followed — a symlink named foo.md in that directory copies the contents of any host file the manager can read (e.g. ~/.ssh/id_rsa) into the container, where in-container code can read it.

## Recommendation

Treat directory entries as data, not literals: reject any name that is not /^[A-Za-z0-9._-]+\.md$/ (mirroring safeUploadName's 'refuse anything basename() had to change' stance) and skip the rest with a log line; or add a shellSingleQuote-style quoting step inside filePath() so ContainerFile.name can never break out of the double-quoted assignment. Also switch the listing to readdir(dir, { withFileTypes: true }) and require entry.isFile() so symlinks are skipped, matching what walkSkills() already does.

## Revalidation

**Verdict:** true-positive

Verified end to end, and it is a distinct location from F4 (different file, so not a duplicate under the rules). `readHostOutputStyleFiles` (L30-48) lists the host `output-styles` dir and filters only on `.endsWith('.md')`, and `apply` passes the raw entry name into `claudeConfigFile(`output-styles/${file.name}`, '644')` at L64; `writeFileScript` (container-files.server.ts:48-55) then renders it as `f="${dir}/output-styles/<name>"`, a double-quoted bash assignment in which `$(…)`, backticks, `\` and `"` all remain live — so a host file named ``x`cmd`.md`` or `x";cmd;".md` executes `cmd` in the container on every boot and rebuild, as the remote user or as root when `remote_user` is unresolved (exec.server.ts:89). This directly contradicts the `ContainerFile` docblock ('callers must pass literal, trusted values only'), and I confirmed via grep that these two dynamic call sites are the only ones in the repo. The symlink sub-claim also checks out: `readdir(dir)` is called without `withFileTypes`, so a `Dirent`/`isFile()` filter never runs and the subsequent `readFile(join(dir, name))` follows a symlink — `walkSkills` in claude-code-skills.ts:52 does gate on `entry.isFile()`, which is the correct contrast. Reachability is narrower than F4 and I weighed that: `apply` returns early unless `resolveEffectiveOutputStyle()` is non-null (L56-60), so an output style must be configured either in Codebay's `claude_output_style` option or in the host `~/.claude/settings.json`, and the `output-styles` dir is less likely to receive third-party content than `skills/` (which has a sync path and is commonly populated by cloning a repo). The write also lands in whatever `claude_config_dir` points at, so an operator who aims that setting at a shared or agent-writable directory widens the source further. Impact is container-scoped execution with access to the injected GitHub/Claude credentials — not a host escape, since the host side is only a dockerode API payload — so MEDIUM is appropriate; the fix is the same as F4's: pass the destination as an argv entry, or allow-list the name.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-21)
