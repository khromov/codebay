# [BUG] Verify-package port range overlaps Codebay's own instance host-port range and is never probed for bindability

**File:** [`scripts/verify-package.ts`](https://github.com/khromov/codebay/blob/deepsec/scripts/verify-package.ts#L58-L87) (lines 58, 86, 87)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The port is derived as `8100 + Math.floor((Date.now() / 1000) % 700)` (L58), i.e. 8100-8799. That sits entirely inside Codebay's own instance host-port range, PORT_BASE 8001 to PORT_MAX 8999 (config.server.ts L65-66), which allocatePort() hands out to running instances and port forwards.

Unlike allocatePort, this script never probes the port for bindability (there is no isHostPortBindable equivalent here) and never falls back. So running `bun run verify:package` on a machine that has sandboxes running — the normal state of a developer's machine for this project — can pick a port a live instance or forward already publishes. Bun then fails to bind, the child exits, and the loop throws `server exited with code N` (L87), failing the pre-publish gate for a reason unrelated to the tarball. The derivation is also only second-granular, so two concurrent runs (or a CI matrix on one runner) collide with each other for the same reason.

## Recommendation

Pick a port outside 8001-8999 (the manager's own default 6969 range is also taken, so e.g. 9100-9899), and probe it before use — retry on EADDRINUSE across a handful of candidates, or bind an ephemeral listener with Bun.listen({ port: 0 }) to let the OS choose and pass that port to the child. Mixing a random component into the seed instead of only Date.now()/1000 would also stop two concurrent runs colliding.

## Revalidation

**Verdict:** true-positive

The two mechanical claims are both verified. scripts/verify-package.ts:58 derives `port = 8100 + Math.floor((Date.now()/1000) % 700)`, i.e. 8100-8799, which sits wholly inside `PORT_BASE = 8001 … PORT_MAX = 8999` (config.server.ts:65-66) — the same range `allocatePort` (instances.server.ts:362-376) hands to instances and port forwards. And the script has no bindability probe or retry: unlike the product path, which runs `pickBindablePort` against `isHostPortBindable`'s real `Bun.listen` probe (ports.server.ts:17-40), it binds blind, so a squatted port makes the child exit and the loop throws at line 87, failing the pre-publish gate for a reason unrelated to the tarball. Two corrections that lower the stated likelihood and polish. First, `pickFreePort` (ports.server.ts:4-9) scans upward from 8001 and returns the first free port, so Codebay's own allocations cluster at 8001, 8002, … — reaching 8100 needs roughly a hundred simultaneously held ports, which is far from 'the normal state of a developer's machine'. The more plausible collision is a non-Codebay listener inside 8100-8799 (8443, 8500, 8501, 8200 are all in range), which the finding does not mention. Second, the failure message is less misleading than claimed: line 87 interpolates `log.join('')`, and the child's stderr carries Bun's own port-in-use error, so the real cause does surface. What remains is a genuine, correctly-described robustness defect in a release gate — a deterministic second-granular port inside the app's own allocation range with no probe, no retry and no fallback — and the recommended fix (move outside 8001-8999, or let the OS pick an ephemeral port) is right. BUG severity is appropriate; the finding's own 'medium' confidence is well calibrated.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
