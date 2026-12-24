# [MEDIUM] Container exec output is buffered into host memory with no ceiling

**File:** [`src/lib/exec.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/exec.server.ts#L9-L130) (lines 9, 10, 18, 116, 117, 118, 130)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`collector()` accumulates every chunk a container writes into an unbounded `Buffer[]`, and `demuxStream` is wired to both collectors unconditionally — so even a `capture: false` exec buffers the command's entire stdout and stderr on the host. There is no byte ceiling anywhere in this module (contrast `EXEC_STDIN_MAX_BYTES`, which guards the *inbound* direction carefully), and no default `timeoutMs`, so the buffer grows for as long as the container keeps writing.

This is the root enabler for a container-to-host denial of service. The always-on log-capture path (`log-capture.server.ts:75`, which calls `tailBlockScript` without its `maxBytes` argument and without a `timeoutMs`) will base64 an arbitrarily large container-chosen file through this collector every 10 seconds. Code running inside any sandbox — the agent, a repo's `postCreateCommand`, a malicious transitive dependency's install script — can run `dd if=/dev/urandom bs=1M count=4096 > ~/.claude/projects/x/boom.jsonl` and the next capture pass will try to concatenate ~5.4 GB of base64 into the manager's heap. `Buffer.concat` in `text()` then doubles it.

The manager is a single process holding every instance's reverse proxy, health monitors, log-capture chains and agent-run pollers, so OOM-killing it takes all of them down at once. No host-side authentication is involved — the trigger is entirely inside the container, which the repo's own threat model names as a boundary to read closely.

## Recommendation

Add a byte ceiling to `collector()` (e.g. a `maxBytes` option on `execInContainer`, default a few MiB): stop pushing chunks past the cap, set a `truncated` flag, and destroy the stream. Skip wiring the collectors entirely when `capture` is false. Consider a conservative default `timeoutMs` so no caller can hang indefinitely by omitting it.

## Revalidation

**Verdict:** true-positive

Verified in full: `collector()` (exec.server.ts:9-20) pushes every chunk into an unbounded `Buffer[]` and `text()` does a `Buffer.concat` + `toString`, and `exec.modem.demuxStream(stream, out.stream, err.stream)` (L118) is wired unconditionally — `opts.capture` only gates whether the buffered text is *returned* (L124/130), never whether it is collected. There is no byte ceiling anywhere in the module, in deliberate contrast to the carefully-enforced inbound `EXEC_STDIN_MAX_BYTES` (L92-99). The container-side trigger is real and needs no host credential: `fetchScript()` in log-capture.server.ts:75 calls `tailBlockScript('$p','$o')` with no `maxBytes` and the fetch exec (L221) passes no `timeoutMs`, so a container that writes a multi-GB file matching the manifest glob (`~/.claude/projects/**/*.jsonl`) has its whole delta base64'd (4/3 inflation) straight into the manager heap on the next pass; `planFetch` only compares sizes, so the big file is always planned. Capture is started for every running instance from `listInstances()`'s `syncLogCapture` and then self-reschedules every 10s inside `tick`, independent of the hub. The manager is one process holding every instance's proxy, health monitors, capture chains and run pollers, so an OOM takes all of them down — and the repo's own threat model names container→host ingress as the boundary to read closely. `Buffer.concat` throwing a RangeError past the ~4 GB limit does not help, since the chunk array is already resident by then. I kept MEDIUM: it is availability-only, and the attacker must already be running code inside a sandbox. Not a duplicate of F2 — different code location (collector/demux vs. `streamEnded`) and a different failure mode (memory growth vs. a promise that never settles).

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
