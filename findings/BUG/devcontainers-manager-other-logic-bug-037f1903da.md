# [BUG] Non-atomic index.json rewrite discards every instance's mapping on a torn write

**File:** [`src/lib/log-capture.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/log-capture.server.ts#L176-L191) (lines 176, 180, 183, 191)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`updateIndex` runs on every capture pass (every ~10s, per instance) and rewrites `index.json` with a bare `writeFileSync` — no tmp+rename. A crash, SIGKILL or full disk mid-write leaves truncated JSON.

The recovery path then makes it worse: the `catch` resets `index = {}` ("Absent or corrupt — start fresh rather than lose this pass") and the function writes back a file containing only the *current* instance. Every other instance's `name` / `source_path` / `created_at` mapping is gone. Since `index.json` is the only thing that maps the opaque `transcript-<id>-<session>.jsonl` filenames in the deliberately-retained flat archive back to a human-readable instance, that archive becomes unattributable — including for instances already deleted, whose rows are no longer in the DB to rebuild it from.

The codebase already uses the right pattern elsewhere: `run.sh` writes its exit file via `printf > "$d/$1.tmp"; mv -f` precisely so a reader can never see it half-written (`agent-runs.server.ts:122`).

## Recommendation

Write to `index.json.tmp` and `renameSync` over the target. On a parse failure, prefer rebuilding the map from `allInstances()` (plus whatever archive filenames exist) over silently collapsing to `{}`.

## Revalidation

**Verdict:** true-positive

Confirmed exactly as written. `updateIndex` (L176-192) runs at the end of every `runCapturePass` — i.e. every ~10s per running instance, and even on a pass with no files (there is a test asserting that: "is a no-op that still indexes when there are no Claude files") — and persists with a bare `writeFileSync(indexPath, JSON.stringify(index, null, 2))`, no tmp+rename. `writeFileSync` truncates at open, so a crash, SIGKILL or ENOSPC between the open and the write leaves an empty or partial file. The recovery path is what converts a torn write into data loss: the `catch` at L182-184 resets `index = {}` and the function then writes back a file containing only the current instance, discarding every other instance's `name` / `source_path` / `created_at`. That matters because `index.json` is the only thing mapping the opaque `transcript-<id>-<session>.jsonl` names in the intentionally-retained flat archive back to a human-readable instance, and for already-deleted instances the DB rows are gone, so it cannot be rebuilt. The codebase already uses the right pattern for precisely this reason — `run.sh`'s `w()` helper writes the exit file via `printf > "$d/$1.tmp"; mv -f` (agent-runs.server.ts:122) so a reader can never see it half-written. Impact is modest (log attribution metadata, not transcripts), which matches the BUG severity; `allInstances()` is available to rebuild the map on a parse failure instead of collapsing to `{}`.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-27)
