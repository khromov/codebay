# [BUG] Ambient DATA_DIR silently disables the test-isolation safety net, letting bun test write to the live database

**File:** [`test-setup.ts`](https://github.com/khromov/codebay/blob/deepsec/test-setup.ts#L21-L32) (lines 21, 32)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

This preload exists to guarantee tests never touch the real data dir, but the entire body is wrapped in `if (!process.env.DATA_DIR)` (L21). When DATA_DIR is already present in the invoking environment, preload skips both the destructive wipe and the redirect to ./.test-data, and leaves process.env.DATA_DIR pointing wherever it already pointed. config.server.ts:8-12 then resolves that value, and db.server.ts pins its SQLite handle to globalThis on first open — so under a single-process `bun test` the whole run transacts against that directory, which may be the production `~/.codebay` or the dev `./.codebay`.

The guard's stated justification does not hold up. The comment says 'Individual tests may still override DATA_DIR to their own temp dir before importing db.server; this is only the safe fallback' — but those per-file overrides are plain `process.env.DATA_DIR = ...` assignments executed after preload, so they win regardless of what preload set. Setting the variable unconditionally would not break them. The conditional therefore buys nothing and is the sole path by which the suite can reach real data.

Failure scenario: a developer (or an agent session driving the local MCP, where exporting DATA_DIR is the documented way to target a specific manager) has `export DATA_DIR=~/.codebay` in the shell, then runs `bun run checks`, which runs `bun test`. Tests insert and mutate rows — instances, options such as default_image, agent_runs — directly in the live app.sqlite. Because `bun test` never executes src/index.ts, it never acquires the DATA_DIR lock from index.ts:31, so this happens concurrently with an already-running manager that holds that lock and polls the same rows: exactly the two-writers-one-DATA_DIR condition this project has previously recorded as corrupting an agent-run row. Impact is bounded to pollution and concurrent-write corruption rather than wholesale loss, since the suite's destructive rmSync calls target mkdtemp directories (for example log-capture.isolated.test.ts builds logsDir/mirrorDir under os.tmpdir()), not DATA_DIR itself — hence BUG rather than HIGH_BUG.

The two scanner hits for process.env.DATA_DIR access (L21, L32) are false positives in themselves: this file is test-only infrastructure, referenced solely by bunfig.toml's `[test].preload`, excluded from the npm tarball (package.json `files` does not list a root test-setup.ts), imported by no module under src/, and it reads no secret.

## Recommendation

Make the isolation unconditional: always wipe and assign the project-local dir, since per-file overrides inside test modules still take effect afterwards. If an ambient override must stay supported, gate it behind an explicit opt-in (e.g. honour DATA_DIR only when CODEBAY_TEST_ALLOW_AMBIENT_DATA_DIR=1 is also set) and hard-fail otherwise with a message naming the directory. As a belt-and-braces check, refuse to run when the resolved directory contains a manager.lock or an app.sqlite that the repo did not create, so a live manager's data dir can never be used as a test target.

## Revalidation

**Verdict:** true-positive

The defect is exactly as described, and the finding's refutation of the guard's own stated rationale is correct. test-setup.ts wraps both the `rmSync` wipe and the `process.env.DATA_DIR = DIR` assignment in `if (!process.env.DATA_DIR)` (L21), so an ambient value skips the safety net entirely; config.server.ts:8-12 then resolves it and db.server.ts pins the handle to globalThis, fixing the path for the whole single-process run. I checked the comment's justification ('individual tests may still override DATA_DIR… before importing db.server') and it does not justify the guard: db.isolated.test.ts:8-13 and picker.isolated.test.ts:13 are plain top-level `process.env.DATA_DIR = mkdtempSync(...)` assignments in the test module body, which Bun evaluates after preload, so they win whatever preload set. CI corroborates this — no workflow sets DATA_DIR for tests (only scripts/verify-package.ts:70 does, for a separate child process). The harm is real and slightly worse than stated: tests call `insertInstance(row)` (instances-lifecycle.isolated.test.ts:90, mcp.isolated.test.ts:289) and overwrite live options, including `setOption('custom_env_vars', '[]')` (instances-lifecycle.isolated.test.ts:356), which would wipe the operator's stored secrets, and `afterEach(() => setOption(MCP_ENABLED_KEY, '0'))` (mcp.isolated.test.ts:58), which would silently disable their MCP server. I confirmed the ceiling the finding claims: no test calls `deleteDatabaseAndShutdown` (the only `rm(DATA_DIR, {recursive:true})`, at instances.server.ts:970), so this is pollution/clobbering plus concurrent-write corruption, not wholesale loss. `bun test` never runs src/index.ts so it never takes the lock from index.ts:31, and this project's own memory records that two writers on one DATA_DIR already NULLed out a finished agent-run row. BUG severity is right.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
