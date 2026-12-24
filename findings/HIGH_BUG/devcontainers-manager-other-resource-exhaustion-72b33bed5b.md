# [HIGH_BUG] Output cap is applied only after the entire payload is decoded on the host

**File:** [`src/lib/sandbox-ops.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/sandbox-ops.server.ts#L42-L126) (lines 42, 47, 51, 52, 74, 77, 78, 126)
**Project:** devcontainers-manager
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`OUTPUT_CAP` (200 KB) is enforced by `cap()`, which runs on the already-decoded string — long after the whole payload has crossed into the manager process. The in-container scripts emit `base64 < "$o"` (line 77), `base64 < "$e"` (line 78) and `base64 < "$1"` (line 126) with no `head -c`, so there is nothing bounding the transfer at the source either. `exec.server.ts`'s collector has no ceiling of its own, so the bytes accumulate unbounded.

The amplification is roughly 5x the base64 payload before anything is trimmed: the concatenated stdout Buffer, the `afterMarker` slice, the whitespace-stripped copy from `.replace(/\s+/g, '')`, the decoded Buffer, and the final UTF-8 string all coexist.

Two easy triggers through the MCP tools:
- `read_file` with a path to a large or pseudo-infinite regular file. `[ ! -f "$1" ]` passes for `/proc/kcore`, whose reported size is physical-memory-scale, so `base64 < "$1"` streams until the 30s backstop fires — and the timeout path still calls `out.text()`, concatenating everything read.
- `exec_command` running an ordinary verbose build or test suite that emits hundreds of megabytes.

Because the manager is one process holding every instance's proxy, health monitors and run pollers, an OOM here is an outage for all of them — triggered by an agent doing something that looks innocuous.

## Recommendation

Append `| head -c <cap*4/3>` to each `base64` emission so the container stops writing once the host can no longer use the bytes, and surface the truncation in the returned `truncated` flag. Pair with a hard ceiling in `exec.server.ts`'s collector so no future caller can reintroduce this.

## Revalidation

**Verdict:** true-positive

Verified end-to-end. `cap()` (sandbox-ops.server.ts:51-55) operates on an already-decoded JS string, and `decodeBlock` (42-49) only runs after `execInContainer` has returned the full capture. The in-container emitters — `base64 < "$o"` / `base64 < "$e"` (77-78) and `base64 < "$1"` (126) — carry no `head -c`, so nothing bounds the transfer at the source. `exec.server.ts`'s `collector()` (9-20) pushes every chunk into an unbounded array and `Buffer.concat`s on demand, with no ceiling; and the timeout branch at exec.server.ts:119-127 still calls `out.text()` before returning, so even a timed-out call materialises everything read. The asymmetry is telling: inputs are hard-capped (`EXEC_STDIN_MAX_BYTES`, `WRITE_FILE_MAX_BYTES`, enforced with a test) while outputs are not, and the codebase already owns the correct idiom — `tailBlockScript(path, offset, maxBytes)` in log-capture.server.ts:61-66 emits `| head -c <max>` — it is simply not applied here. Reachability is real: `exec_command` accepts `timeout_seconds` up to 3600 and writes stdout to a container tmpfile that is then base64'd wholesale, and `read_file` passes an unvalidated path (absolute paths and `../` escape the `cd`, since only `[ ! -f "$1" ]` gates it) with a 30s window on a local Docker socket. Two corrections to the finding's framing: the `/proc/kcore` example is weak (reading it needs CAP_SYS_RAWIO, which Docker drops by default, so it would land in F2's silent-empty path instead), and the amplification is ~4-5x rather than exactly 5x. Neither weakens the core defect. I kept HIGH_BUG: the trigger is an ordinary verbose build rather than malice, the manager is a single process holding every instance's proxy, health monitors and run pollers, and the fix is two lines. Mitigating context (not enough to downgrade): MCP is off by default and bearer-token gated, containers survive a manager OOM, and reconcile re-derives orphaned `creating` rows.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
