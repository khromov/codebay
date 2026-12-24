# [MEDIUM] Attention signal amplifies into an unbounded reconcile storm (no rate limit, no coalescing)

**File:** [`src/lib/bridge.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/bridge.server.ts#L17-L33) (lines 17, 24, 27, 33)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `rate-limit-bypass`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Every attention *state change* calls `triggerReconcile()` (L24, L33), which is `void reconcileInstances(true)` (instances.server.ts:321) → a full `listInstances()`: one dockerode `docker inspect` per instance with a container, a `.git/HEAD` read per instance, `syncHealthMonitors`/`syncLogCapture`, three more SQL queries, then a forced JSON broadcast to every connected socket. There is no debounce, no in-flight coalescing and no rate limiting on the route that drives it (routes.ts:722). The only guard is `if (attention.get(id) === state) return` (L18), which suppresses repeats of the same value but not alternation — `state=done`, `state=waiting`, `state=done`… each flips the map and fires a fresh reconcile. The bridge token that authorises this is written into a file inside the container (container-injections/attention-hooks.ts:82), so *any* process in a sandbox — including the untrusted code the sandbox exists to contain — can read it and loop on `curl host.docker.internal:$PORT/api/bridge/attention?...`. A few hundred requests per second multiply into hundreds of concurrent Docker API round trips per second plus a broadcast flood to every open browser tab, degrading or wedging the manager and every other instance it is reconciling. (Reachable wherever the bridge works at all, i.e. HOST=0.0.0.0 as `bun run dev` sets, or the `--network host` DooD image.)

## Recommendation

Coalesce reconciles: keep a pending-flag/timer so `triggerReconcile()` schedules at most one run per ~250-500 ms and never overlaps an in-flight one. Additionally rate-limit `/api/bridge/attention` per instance id (Mochi already supports a per-route `rateLimit`, see `checkRouteLimit` in Mochi.ts), and ignore flips that arrive faster than the UI can render.

## Revalidation

**Verdict:** true-positive

Confirmed. `setAttention`/`clearAttention` (bridge.server.ts:17-34) call `triggerReconcile()` on every state *change*, and `triggerReconcile` is a bare `void reconcileInstances(true)` (instances.server.ts:321-323) with no debounce, no pending-flag and no in-flight coalescing. Each call runs a full `listInstances()`: one dockerode `inspect` per instance with a container (`isRunning`, docker.server.ts:29-36, uncached), a `.git/HEAD` read per instance, `syncHealthMonitors` + `syncLogCapture`, `openRuns()` + `allForwards()` + `allInstances()`, and a forced JSON broadcast to every socket. The only guard is `attention.get(id) === state`, which suppresses repeats but not alternation, so `state=done` / `state=waiting` / `state=done` fires a fresh reconcile each time. `/api/bridge/attention` (routes.ts:722-749) has no rate limit, and `tokenAuthenticated()` exempts it from Basic Auth and the CSRF header, so the only credential needed is the `bridge_token` — which `attention-hooks` writes into a file inside the container, i.e. available to exactly the untrusted code the sandbox exists to contain. I did verify the two sync helpers are map-guarded and therefore cannot stack timers, which bounds the damage somewhat; the amplification is R requests/sec × N instances of unawaited Docker API calls plus a broadcast flood. Reachability is better than the finding's cautious parenthetical suggests: on macOS Docker Desktop/OrbStack `host.docker.internal` reaches host services bound to 127.0.0.1, so the default loopback bind does not block this. Impact is degradation of the manager and every sandbox it reconciles — no disclosure, no privilege gain — so MEDIUM sits at the low end but is defensible as a container→host amplification path.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
