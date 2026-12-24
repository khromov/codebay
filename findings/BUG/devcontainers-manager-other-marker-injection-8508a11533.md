# [BUG] Raw container stderr is emitted after the state marker, so a run can spoof the exit code the host records

**File:** [`src/lib/agent-runs.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/agent-runs.server.ts#L178-L510) (lines 178, 510)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-marker-injection`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

pollScript prints the state line first, then — on the same captured stdout — a line of RAW, un-encoded stderr: `printf '__CODEBAY_RUNERR__%s\n' "$(tail -c 2000 "$d/stderr.log" | tr '\n' ' ')"` (L178). Every other payload in this codebase is base64-framed precisely because the capture stream is text, but this one is not. markerLine() resolves the marker with `lastIndexOf` (exec.server.ts L43-54), so a later occurrence wins.

If `$d/stderr.log` contains the literal string `__CODEBAY_RUNSTATE__0\t1`, the host parses the exit code and liveness from the attacker-chosen text instead of the real exit file (L510). The file lives in the container's own HOME (`$HOME/.codebay/runs/<id>/stderr.log`), so anything in the container — including a Claude run that was prompt-injected by repo content it read — can write it, or make claude print it on stderr. Effect: a failed or still-running run reports `exit 0`/`done`, or an in-flight run is finalized early; the row's integrity is decided by the sandbox rather than by the exit file the rest of this module is carefully ordered around.

## Recommendation

Base64 the stderr tail like every other payload here (decode on the host), and parse the state marker from its first occurrence after a per-pass nonce rather than with lastIndexOf.

## Revalidation

**Verdict:** true-positive

The framing defect is exactly as described and is the one un-encoded payload in this module: `printf '${ERR_MARKER}%s\n' "$(tail -c 2000 "$d/stderr.log" | tr '\n' ' ')"` (L178) emits raw container text onto the same captured stdout *after* the state line, and `markerLine` → `afterMarker` resolves with `lastIndexOf` (exec.server.ts:43-54), so a later `__CODEBAY_RUNSTATE__` in that tail wins over the real one. Everything else here is base64-framed precisely because the capture stream is text, and base64's alphabet excludes `_`, which is why only this line is injectable. A run whose final stderr bytes are `__CODEBAY_RUNSTATE__0\t1` therefore has its exit code and liveness parsed from attacker text at L510, and since `failed = state.isError || exitCode !== 0`, a crashed run can be recorded as `done`/exit 0. The same text precedes the real `FETCH_MARKER`, and `parseFetchBlocks` takes the *first* occurrence, so an injected block would also displace the real stream bytes that `mirrorChunk` appends. Two corrections to the write-up's impact: the ERR line is gated on `[ -n "$ex" ]`, so this cannot finalise a still-running run (only the terminal pass is injectable), and the "integrity decided by the sandbox" framing overstates the escalation — `$d/exit`, `$d/pgid` and `stream.jsonl` all live in the same container-owned directory, so anything that can write `stderr.log` can lie about the exit code directly. It stays a genuine BUG: inconsistent framing in a marker-parsed channel, with a real (if narrow) integrity consequence for the host's record of a run, and the fix (base64 the stderr tail, parse the state marker from the first occurrence after a per-pass nonce) matches the rest of the module.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
