# [BUG] An empty fetch block truncates the restore mirror and rolls the archive

**File:** [`src/lib/log-capture.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/log-capture.server.ts#L227-L240) (lines 227, 234, 235, 236, 240)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

In `runCapturePass`, a fetched block is written with no check that it actually carried bytes. `fetchScript` emits a framed block for every job unconditionally — `printf FILE_MARKER...; tail -c "+$o" "$p" 2>/dev/null | base64; printf END_MARKER` — so when `tail` produces nothing the block is still parsed, yielding `{path, base64: ''}` and a zero-length `Buffer`.

On the `job.startByte === 1` branch that is destructive: `rollOver(archive)` renames the flat archive aside to `<name>.<n>.jsonl` and `writeFileSync(mirror, bytes)` overwrites the per-instance mirror with zero bytes. The mirror is the read-only bind-mount source that `claude-history` restores a rebuilt container's transcripts from, so this discards the restore data.

The window is real because the manifest and the fetch are two separate container execs: a file that `wc -c` reported with a nonzero size can be deleted, renamed or become unreadable before the fetch reads it. `startByte === 1` is taken whenever `size < existing`, i.e. exactly the rebuild path this mirror exists to serve.

`agent-runs.server.ts`'s equivalent (`mirrorChunk`, line 259) gets this right — `if (!bytes.length) return null` — so the guard is already established practice in the codebase.

## Recommendation

Skip a block whose decoded buffer is empty before touching either destination (`if (!bytes.length) continue;`), matching `mirrorChunk`. The next pass will re-plan the fetch from the unchanged mirror size.

## Revalidation

**Verdict:** true-positive

The missing guard is real and I confirmed the parse produces the destructive input. `fetchScript` emits a framed block unconditionally, so when `tail` yields nothing the output is `FILE_MARKER\t<path>\n\nEND_MARKER`; `parseFetchBlocks` (L130-147) finds `nl !== -1`, strips whitespace and returns `{path, base64: ''}`, giving a zero-length Buffer at L227. On the `startByte === 1` branch (L234-236) that calls `rollOver(archive)` and `writeFileSync(mirror, bytes)` — the mirror, which is the read-only bind-mount source `claude-history` restores from, is replaced with zero bytes and an archive generation is consumed. `agent-runs.server.ts:259-267` has exactly the guard that is missing here (`if (!bytes.length) return null`), so this is an inconsistency with established practice in the codebase. Beyond the manifest/fetch TOCTOU the finding describes (two separate execs, so a file `wc -c` reported can vanish before `tail` reads it), I found a deterministic container-side trigger: `manifestScript`'s `while IFS= read -r f` re-splits `find` output, so a file whose name contains a newline yields a first segment that does not exist, `wc -c` fails, `Number('')` is 0 — which `parseManifest` accepts as finite — and `planFetch` takes `size < existing` → `startByte = 1`, after which the fetch of that nonexistent path returns an empty block and zeroes the mirror entry. Impact is narrower than the write-up claims, which is why I would not raise the severity: this branch is already the "replace the mirror" path by design (the shrink-on-rebuild test at log-capture.isolated.test.ts:208-217 asserts exactly that), and the mirror self-heals from the container on the next pass — the genuine damage is a transient empty restore source, loss of mirror-only pre-rebuild history when the container file is simultaneously unreadable, and spurious archive generations. BUG is right.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-27)
