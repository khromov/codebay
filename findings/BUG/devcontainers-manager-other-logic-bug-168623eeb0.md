# [BUG] Health check cannot detect a failed injection when the effort setting is `max`

**File:** [`src/container-injections/claude-effort-level.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-effort-level.ts#L140-L167) (lines 140, 167)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`apply()` writes two artifacts: the shell env file via `installShellEnvFile` (L152) and the settings.json patch via `mergeClaudeSettings` (L154). `check()` (L166-176) only reads settings.json and never probes the env file.

For the `max` setting this makes the health row meaningless. `persistable()` (L49) maps `max` to null because settings.json silently drops it, so `effortSettingsPatch` returns `{}` for `setting === 'max'`: `top` is null, the `if (top)` guard leaves `table` empty, and the patch has neither effortLevel nor modelSettings. `apply()` therefore skips mergeClaudeSettings entirely (L153-155) and the env file -- `export CODEBAY_CLAUDE_EFFORT=max` (L140) -- is the entire payload. Meanwhile `check()` destructures `{ modelSettings = {}, effortLevel }` from that same empty patch, so `effortLevel === undefined` short-circuits the first clause to true and `Object.entries({}).every(...)` is vacuously true: it returns true unconditionally, with no container state consulted. A container where installShellEnvFile failed (read-only home, missing rc files, exec error) reports a green health row, and every subsequent `claude` session silently runs at the container's default effort instead of max.

The sibling injections that write the same kind of file get this right and show the intended shape: claude-code-custom.ts:111 and host-env-vars.ts:96 both end their check() with `containerFileExists(target, shellEnvFile(ENV_FILE_NAME))`.

## Recommendation

Have check() also verify the env file, mirroring the siblings -- e.g. `const envOk = uniformEffort(...) === 'max' ? await containerFileExists(target, shellEnvFile(ENV_FILE_NAME)) : true;` and AND it into the existing result (or assert the `unset` variant's presence too, so a stale max file after a downgrade is caught as well).

## Revalidation

**Verdict:** true-positive

Every step of the chain verifies. `persistable()` (L49) maps `max` to null, so in `effortSettingsPatch`'s else-branch `top` is null, the `if (top)` guard at L73 leaves `table` empty, and both `if (top)` (L76) and `Object.keys(table).length` (L77) are falsy — the patch is `{}`. The project's own test asserts exactly this: 'max is never written, since Claude Code drops it from settings.json' (claude-effort-level.isolated.test.ts:104-106). `apply()` therefore unconditionally writes the env file (L152) while skipping `mergeClaudeSettings` (L153-155), making `export CODEBAY_CLAUDE_EFFORT=max` the entire payload. `check()` then destructures that same empty patch: `effortLevel` is `undefined` so the first `||` clause short-circuits true, and `Object.entries({}).every(...)` is vacuously true — it returns true no matter what the container holds (the `readClaudeSettings` round-trip still happens, but its result cannot influence the verdict, so the finding's 'no container state consulted' is accurate in substance). I confirmed nothing else covers the gap: grepping `.codebay-claude-effort-env` shows the only other consumer is `SOURCE_INJECTED_ENV` in devcontainer.server.ts:242-249, and `claude-permission-mode.check()` verifies only its own alias line in the rc files, not the env file or the `. "$HOME/…"` source line. The functional impact is real: both launcher paths (`launchClaude`, devcontainer.server.ts:221) and the alias (claude-permission-mode.ts:19) gate `--effort` on `$CODEBAY_CLAUDE_EFFORT` being set, so a failed `installShellEnvFile` silently drops interactive sessions to the container default while the health row stays green — MCP runs are unaffected since `startRun` resolves `defaultRunEffort()` host-side, which matches the finding's 'every subsequent claude session' scoping. The sibling citations are correct verbatim (claude-code-custom.ts:111 and host-env-vars.ts:96 both end with `containerFileExists(target, shellEnvFile(ENV_FILE_NAME))`), and claude-effort-level is the only env-file writer that declares a `check()` yet never probes its file. The gap is slightly wider than stated — a `default` setting inheriting a uniformly-`max` host produces the same empty patch and the same vacuous check — which only reinforces it. Trigger requires an env-file write failure (read-only home, rc-file perms, exec error), which `apply()` does log as a warning, so this is correctly rated a BUG rather than anything security-relevant; the health row is the durable signal since the log buffer is in-memory and capped.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
