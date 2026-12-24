# [MEDIUM] Always-on capture pulls unbounded container-controlled files with no cap and no timeout

**File:** [`src/lib/log-capture.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/log-capture.server.ts#L61-L221) (lines 61, 62, 64, 65, 70, 75, 211, 221)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`tailBlockScript` takes an optional `maxBytes` that renders `| head -c <n>`, but `fetchScript()` calls it as `tailBlockScript('$p', '$o')` — no cap. The exec that runs it (line 221) also passes no `timeoutMs`, as does the manifest exec (line 211). The `while` loop ships every planned job in one exec, so a single pass can emit the full delta of every transcript file at once.

The asymmetry is the tell: `agent-runs.server.ts:180` calls the very same helper as `tailBlockScript('$d/stream.jsonl', ..., POLL_CHUNK_BYTES)` with a 2 MiB per-pass ceiling, and its comment explains exactly this failure mode ("Unbounded, a mirror far behind ... makes every pass time out at the same offset"). Log capture never got the same treatment.

Attack path, entirely from inside a container and with no host credential: write a huge file matching the manifest glob — `dd if=/dev/urandom bs=1M count=4096 > ~/.claude/projects/x/boom.jsonl`. `planFetch` sees `size > existing`, the fetch base64s the whole thing (~5.4 GB), and `exec.server.ts`'s uncapped collector concatenates it into the manager heap. Capture is documented as "Always on, both modes, no setting", runs every 10s, and is started for every running instance by the reconcile hook — so there is nothing to disable and no authenticated step to pass.

Secondary impact: whatever does arrive is written to both `<DATA_DIR>/logs/` (which deliberately outlives instance deletion) and the per-instance mirror, so the same primitive fills the host disk.

## Recommendation

Pass a per-pass `maxBytes` to `tailBlockScript` in `fetchScript()` (mirroring `POLL_CHUNK_BYTES`) so a backlog drains over several passes instead of one, and give both the manifest and fetch execs a `timeoutMs`. Optionally skip or warn on a manifest entry whose reported size exceeds a sane transcript ceiling.

## Revalidation

**Verdict:** true-positive

Confirmed line by line. `tailBlockScript` renders the cap only when `maxBytes` is supplied (`const cap = maxBytes ? \` | head -c ${maxBytes}\` : ''`, L61-68), and `fetchScript()` calls it as `tailBlockScript('$p','$o')` with no cap (L75) inside a `while` loop that ships every planned job in one exec; neither the manifest exec (L211) nor the fetch exec (L221) passes `timeoutMs`. The asymmetry the finding points at is real and is the strongest evidence: agent-runs.server.ts:180 calls the same helper with `POLL_CHUNK_BYTES` (2 MiB) and its comment at L66-70 spells out this exact failure mode. The trigger needs no host credential — a container writes a large `*.jsonl` under `~/.claude/projects/`, `planFetch` sees `size > existing` and plans `startByte = existing+1`, and the whole delta is base64'd through `exec.server.ts`'s uncapped collector (F1) into the manager heap. Capture is documented as always-on with no setting, is started for every running instance by `syncLogCapture` from `listInstances()`, and `tick` then self-reschedules every 10s on its own timer, so there is no step to authenticate past and nothing to turn off. The secondary disk impact is also real: whatever does arrive is written to both the per-instance mirror and the flat `<DATA_DIR>/logs/` archive that deliberately outlives instance deletion. This is a distinct defect from F1 (missing cap at the call site vs. missing ceiling in the collector) and lives in a different file, so it is not a duplicate. MEDIUM is appropriate.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-27)
