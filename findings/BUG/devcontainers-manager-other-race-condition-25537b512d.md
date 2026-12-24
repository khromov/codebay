# [BUG] startHealthMonitor can leave two concurrent probe chains despite the clearTimeout guard

**File:** [`src/lib/health.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/health.server.ts#L107-L118) (lines 107, 117, 118)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-race-condition`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The seed `tick` schedules `mon.timer` before its promise resolves, then the `.then` callback awaits `relaunchSurface(row)` — which does a `surfaceAccessible` probe (up to 2s) plus an `execInContainer`, routinely longer than the 1s FAST_REFRESH_MS. While that await is pending, the scheduled timer fires and starts a tick of its own. If that tick is still in flight (awaiting `check()`, which is two docker inspects, a 2s-timeout fetch and one exec per injection) when `relaunchSurface` resolves, `clearTimeout(mon.timer)` clears an already-fired timer id and does nothing; the in-flight tick then re-arms `mon.timer` alongside the fresh `void tick(row, mon)` started on line 118. Both chains pass the `monitors.get(row.id) !== mon` identity check because they share the same `mon`, so the comment on line 116 ("so a single chain survives") does not hold. Effect: doubled probe rate for the monitor's whole lifetime — every injection's `check()` is exec'd into the container twice per cycle, and every snapshot is broadcast twice. Self-healing only on `stopHealthMonitor`, since the orphan chain then sees a different map entry and returns.

## Recommendation

Give the monitor a generation counter or an `inFlight` flag that `tick` checks and sets, so a tick already running is abandoned rather than raced; or move the relaunch decision inside `tick` so there is only ever one scheduler.

## Revalidation

**Verdict:** true-positive

I walked the interleaving line by line and the race is real. The seed `tick` assigns `mon.timer = setTimeout(…, delay)` (health.server.ts:91) *before* its promise resolves, and in the relaunch case the seed snapshot is `containerRunning && !codeServerAccessible && !everAccessible`, so `nextProbeDelay` returns FAST_REFRESH_MS = 1000ms. The `.then` callback then awaits `relaunchSurface(row)`, which does a `surfaceAccessible` probe (up to 2000ms when something accepts the socket but doesn't answer — exactly the state that got us here) plus an `execInContainer` whose `bash -lc` pays for the container's login profile. If that takes longer than 1000ms, T1 fires and starts a second tick whose `check()` is expensive (two docker inspects, a 2s-timeout fetch, and one exec per injection — the registry has ~20 of them, so hundreds of ms to seconds). When `relaunchSurface` resolves inside that window, `clearTimeout(mon.timer)` (line 117) clears the already-fired T1 handle and does nothing, and `void tick(row, mon)` (line 118) starts a third chain. Both in-flight ticks then assign `mon.timer`, so only one handle is tracked while both chains keep self-rescheduling; the `monitors.get(row.id) !== mon` guard (line 83) compares monitor identity, not chain identity, and both chains share the same `mon`, so the comment on line 116 does not hold. The precise race window is `relaunchSurface` duration ∈ (1000ms, 1000ms + check duration) — wide, because the check duration is the larger of the two. Effect is as stated: doubled broadcast and doubled per-injection `check()` execs for the monitor's lifetime, self-healing only via `stopHealthMonitor` (and even then the orphan chain runs one more full probe + `broadcastHealth` before its identity check returns, since both happen before line 83). No security impact; BUG is the right severity.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-10)
