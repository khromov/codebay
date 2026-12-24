# [BUG] No default exec timeout: one wedged exec permanently kills its caller's chain

**File:** [`src/lib/exec.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/exec.server.ts#L69-L119) (lines 69, 70, 71, 85, 119)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-resource-leak`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`streamEnded` only arms a timer when `timeoutMs` is passed (`const timer = timeoutMs ? setTimeout(...) : null`), and most callers omit it: every injection `apply()`, every injection `check()` via `checkPresence`, `log-capture.server.ts`'s manifest and fetch execs, and `relaunchSurface`. A single exec whose stream never ends (a login profile that blocks on stdin, a `bash -lc` wedged behind a dpkg lock, a dropped daemon socket) hangs its awaiting promise forever, holding the exec stream and both collectors live.

The consequences are not transient, because each consumer treats "my tick never returned" as "I'm still alive":
- `health.server.ts:79` — `tick` never reaches its `setTimeout` reschedule, so the probe chain dies. `syncHealthMonitors` won't restart it because `monitors.has(id)` is still true and the row is still `running`. That instance's health panel silently freezes until it is stopped or rebuilt.
- `log-capture.server.ts:256` — same shape: `cap.timer` is never rescheduled, so transcript mirroring for that instance stops silently.
- `instances.server.ts:586` — a hung injection blocks `Promise.all` inside `provision()`, so `inFlight.delete(row.id)` in the `finally` never runs. The row stays `creating` forever; `reconcilesFromDocker` refuses to re-derive it and `rebuildInstance` returns early on `inFlight.has(id)`, so Rebuild is a no-op.

## Recommendation

Give `execInContainer` a conservative default `timeoutMs` (overridable, with an explicit opt-out for the few genuinely long-running calls). Separately, make the health and log-capture ticks reschedule from a `finally` so a failed or hung pass cannot silently end the chain, and have `provision()` bound the injection phase as a whole.

## Revalidation

**Verdict:** true-positive

The premise checks out exactly: `streamEnded` arms a timer only when `timeoutMs` is truthy (L71), and a repo-wide grep for `timeoutMs` shows it is passed *only* from agent-runs.server.ts and sandbox-ops.server.ts — every injection `apply()`, every `check()` via `checkPresence` (L145, no timeout), every `container-files.server.ts` helper, both log-capture execs and `relaunchSurface` omit it. I verified each consequence in the source. health.server.ts:79-91 — `tick` awaits `check(row)` (whose `Promise.all` includes every injection `check()`), and the `setTimeout` reschedule is the last statement, so a hung probe ends the chain while `monitors.has(id)` stays true, which makes `syncHealthMonitors` (L136) refuse to restart it. log-capture.server.ts:256-272 has the identical shape. instances.server.ts:586-596 awaits `Promise.all(stage.map(...))` unbounded, so a hung injection never reaches `finally { inFlight.delete(row.id) }` (L620); `reconcilesFromDocker` (L128-134) then refuses to re-derive a `creating` row that is still in `inFlight`, and `rebuildInstance` early-returns on `inFlight.has(id)` (L829) — so the row is wedged in `creating` with Rebuild a permanent no-op until the manager restarts. The hang is not hypothetical: a container that plants a FIFO where one of these scripts reads (e.g. `wc -c < "$f"` in `manifestScript`, reachable because `find`'s newline-containing output is re-split by `while read -r f`, or `cat "$f"` in `readFileScript`) blocks the exec forever, and a daemon socket that half-closes emits neither `end` nor `error`. BUG severity is right — availability and state consistency, not a boundary crossing.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
