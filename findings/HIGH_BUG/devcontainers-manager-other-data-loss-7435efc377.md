# [HIGH_BUG] A run is finalized from a possibly-truncated mirror, silently losing its result, cost and structured output

**File:** [`src/lib/agent-runs.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/agent-runs.server.ts#L70-L540) (lines 70, 180, 528, 540)
**Project:** devcontainers-manager
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-data-loss`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Each poll pass caps the bytes it pulls out of the container at POLL_CHUNK_BYTES (2 MiB) by passing `maxBytes` into tailBlockScript (L180), which renders `tail -c +N file | head -c 2097152 | base64` (log-capture.server.ts L61-68). The framed block carries NO indication that it was truncated, and nothing compares the mirror's size against the container file's size.

The terminal fold then runs on the FIRST pass that observes the exit file, unconditionally (L540-567): `const state = exitRaw ? stateFromMirror(...)` (L528) re-reads the whole mirror, but the mirror is only as complete as the capped fetches made it. Everything the row needs — `result`, `structured_output`, `cost_usd`, `num_turns`, `duration_ms` — comes exclusively from the single terminal `result` event on the LAST line of the stream (agent-run-stream.ts L163-180). So whenever more than 2 MiB of stream is still un-mirrored at the moment the exit file appears, the run is written as `status: 'done'`, `result: null`, `cost_usd: null`, `structured_output: null`.

Realistic triggers: (a) the manager restarts mid-run — `resumeRuns()` exists for exactly this — and the run finishes while the mirror is megabytes behind; (b) a chatty run (large tool results) that exits with a backlog, since a pass fetches at most ~680 KB/s of backlog against a 3 s POLL_MS. This is the same failure class the comment at L525-527 says already "wrote a NULL result over a successful 26-turn run"; the whole-mirror re-read fixes the stale-cursor variant but not the capped-fetch variant. `drainAfterStop` (L702-721) shares the cap and the same gap.

## Recommendation

Make truncation observable and defer the fold until the mirror has caught up: have the poll script also print the container file's size (e.g. `wc -c`) next to the exit code, and only run the terminal fold once `mirrorSize(runId)` equals it; or treat a fetched chunk whose length equals POLL_CHUNK_BYTES as "more to come" and keep polling (reset missingStrikes) instead of finalizing.

## Revalidation

**Verdict:** true-positive

Fully confirmed, and the consequence is permanent. `pollScript` caps each pass at `POLL_CHUNK_BYTES` via `tailBlockScript('$d/stream.jsonl', String(offset+1), POLL_CHUNK_BYTES)` (L180), rendering `tail -c +N | head -c 2097152 | base64` (log-capture.server.ts:61-68); the framed block carries no truncation indicator and nothing anywhere compares the mirror's size to the container file's. I verified in agent-run-stream.ts:163-180 that `result`, `structured_output`, `num_turns`, `cost_usd` and `duration_ms` are written *only* under `if (event.type === 'result')` — the single terminal event on the stream's last line. The terminal fold at L528-567 is unconditional on `exitRaw`, and `stateFromMirror` re-reads only what the capped fetches managed to mirror, so with more than 2 MiB un-mirrored at the moment the exit file appears the row is finalised as `status: 'done'`, `is_error: 0`, `result: null`, `cost_usd: null`, `structured_output: null` (`updateRun` maps missing fields to `patch[col] ?? null`). Because `OPEN_RUN_STATUSES` is `('queued','running')` (db.server.ts:249), the finished row is never polled again and the mirror never catches up — so `get_run`, the Agent log timeline and `readRunLog` all stay truncated forever. The manager-restart path makes this concrete rather than theoretical: `resumeRuns()` exists for it, and if the run finished during downtime the very first pass sees the exit file with the mirror megabytes behind. The whole-mirror re-read added in the comment at L525-527 fixes the stale-cursor variant of the bug that "wrote a NULL result over a successful 26-turn run" but not this capped-fetch variant; `drainAfterStop` (L702-721) shares the cap and can likewise overwrite a saved result with null. HIGH_BUG is justified — silent loss of the only record of a paid run, reported to the caller as success.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
