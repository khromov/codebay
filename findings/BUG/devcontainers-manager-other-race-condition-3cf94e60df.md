# [BUG] Stage 1 breaks its own same-resource invariant when the custom endpoint is enabled, and the test no longer catches it

**File:** [`src/lib/injections.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/injections.server.ts#L57-L74) (lines 57, 58, 59, 60, 62, 71, 74)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The contract on `buildStages` states: "Injections within a stage apply in parallel, so no two of them may write the same container resource." `provision()` enforces the parallelism with `await Promise.all(stage.map(...))` (`instances.server.ts:587`).

With `custom_endpoint_enabled = 1`, `resolveInjectionStages` swaps `claudeCodeCustom` into the stage-1 Claude slot (line 71). Both it and `claudeEffortLevel` (line 74) call `installShellEnvFile` — `claude-code-custom.ts:71` and `claude-effort-level.ts:152` — which at `container-files.server.ts:172` appends a source line to `SHELL_RC_FILES`, i.e. the same `~/.bashrc` and `~/.zshrc`. Two concurrent rc writers in one stage, which is precisely what the stage boundaries exist to prevent.

The in-repo invariant test does not catch it because its `WRITES` map is stale: `injections.isolated.test.ts:256` declares `'claude-effort-level': ['settings-json']`, omitting both `'rc'` and its own env file, so `assertNoSameStageClobber` sees no conflict even though it iterates both values of `custom_endpoint_enabled`. The ordering test at line 337 is weakened the same way — it asserts the custom slot precedes `claude-code-models` but never compares it against `claude-effort-level`, where the relation is already equality rather than less-than. Adding `'rc'` to line 256 makes the existing test fail.

Practical impact today is small — the two appends are distinct lines and each `printf ... >>` is a single O_APPEND write, so the realistic worst case is a duplicated line rather than a lost one. The finding is that the stated invariant is violated and the test that is supposed to vouch for it no longer does, so the next rc writer added to stage 1 lands with no warning.

## Recommendation

Move `claudeEffortLevel` out of stage 1 (or the Claude slot out of the rc-writing set), then correct `WRITES` in `injections.isolated.test.ts:256` to `['settings-json', 'claude-effort-env-file', 'rc']` and extend the rc ordering chain to include it, so the test actually guards the invariant.

## Revalidation

**Verdict:** true-positive

Every specific claim checks out against HEAD. `buildStages`' contract comment (injections.server.ts:57-61) states that same-stage injections 'may [not] write the same container resource', and `provision()` really does run them concurrently via `await Promise.all(stage.map(...))` (instances.server.ts:587). With `custom_endpoint_enabled === '1'`, `resolveInjectionStages` (line 105) substitutes `claudeCodeCustom` into the stage-1 Claude slot at line 71, and `claudeEffortLevel` sits at line 74 in that same stage. Both call `installShellEnvFile` (claude-code-custom.ts:71, claude-effort-level.ts:152), which at container-files.server.ts:164-173 appends a source line to `SHELL_RC_FILES` — the same `~/.bashrc` and `~/.zshrc`. I enumerated every rc writer in the tree (claude-aliases, claude-code-custom, claude-code-models, claude-effort-level, claude-permission-mode, host-env-vars, shell-path) and mapped them onto the stages: this is the only collision, and only when the custom endpoint is on, exactly as stated. The test gap is real too: `WRITES['claude-effort-level'] = ['settings-json']` (injections.isolated.test.ts:256) omits both 'rc' and its env file, breaking the convention its neighbours follow (`claude-code-models: ['models-env-file','rc']`, `host-env-vars: ['host-env-file','rc']`). The clobber test at line 293 does iterate both values of `custom_endpoint_enabled`, so adding 'rc' to line 256 would make `assertNoSameStageClobber` fail on the stage-1 pair (claude-code-custom is seen first, then claude-effort-level) — the write-up's prediction is correct. The ordering test at line 330 likewise only compares the custom slot against claude-code-models, never against claude-effort-level. I agree with the finding's own impact caveat: the two appended lines are distinct (different env-file names), each `printf … >>` is a single O_APPEND write, and the `grep -qF` guards are per-line, so today's realistic worst case is a duplicated line rather than a lost one. The defect is that a stated invariant is violated and the test meant to vouch for it no longer can, so the next stage-1 rc writer lands silently. BUG is the right severity.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
