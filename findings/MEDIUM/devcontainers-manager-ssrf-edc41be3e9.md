# [MEDIUM] surfaceAccessible follows redirects, letting a container steer the host's health probe at any URL

**File:** [`src/lib/health.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/health.server.ts#L26) (lines 26)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `ssrf`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`surfaceAccessible` calls `fetch()` without `redirect: 'manual'`, so it follows up to 20 redirects. The URL's host/port is fixed (127.0.0.1:host_port, an integer from the DB — the scanner's SSRF flag on the interpolation itself is a false positive), but *what answers on that port* is the container: code-server/ttyd are ordinary processes the sandbox user, or a malicious repo's postCreate/postStart command, can kill and replace with a server that answers `302 Location: http://169.254.169.254/...`. The health monitor then issues that request from the host's network position every 1-5s (`REFRESH_MS`/`FAST_REFRESH_MS`), and `rescueHijackedPort` (instances.server.ts:465) and `relaunchSurface` (instances.server.ts:877) call it too. This crosses the container->host boundary the repo treats as its trust boundary. Impact is limited: the probe discards the response body entirely (it only cares that *some* response arrived), so this is a blind GET primitive — useful for reaching GET-side-effect endpoints on loopback/RFC1918 and for a 5s-cadence amplifier against an internal host, not for reading data back. Note the proxy in the same codebase does set `redirect: 'manual'` (proxy.server.ts:72), so the default is understood elsewhere.

## Recommendation

Pass `redirect: 'manual'` — a 3xx already proves the port is bound, which is all this probe measures. Consider `method: 'HEAD'` and cancelling the body as well.

## Revalidation

**Verdict:** true-positive

Confirmed on all three legs. (1) `surfaceAccessible` (health.server.ts:23-31) calls `fetch` with only an `AbortSignal.timeout(2000)` — no `redirect` option, so the default `follow` applies and Bun will chase up to 20 hops, cross-host included (server-side fetch enforces no CORS). (2) The responder is container-controlled: `writeOverrideConfig` renders `appPort` as `127.0.0.1:${hostPort}:${servedPort}` (devcontainer.server.ts:677-680), publishing the container's 8080/7681 straight onto host loopback, and the sandbox user (or a malicious repo's postCreate/postStart) can replace code-server/ttyd on that port — the codebase already anticipates non-Docker squatters on the host side in `rescueHijackedPort`. (3) The probe is driven repeatedly from the host: the monitor re-probes every 1-5s (`REFRESH_MS`/`FAST_REFRESH_MS`), plus `rescueHijackedPort` (instances.server.ts:465) and `relaunchSurface` (instances.server.ts:877). So a container obtains a recurring blind GET with an arbitrary http(s) URL issued from the host's network position — a genuine crossing of the container→host boundary this project treats as its trust boundary. Supporting the finding's 'understood elsewhere' point, `proxyHttp` in the same repo does pass `redirect: 'manual'` (proxy.server.ts:72). I agree with the finding's own limits: the response body is discarded and the boolean never travels back to the container, so there is no read-back oracle — this is a blind GET primitive (loopback/RFC1918 GET-side-effect endpoints, metadata services, a 1-5s amplifier), not data exfiltration, and a redirect to a non-HTTP scheme would be a fetch network error. Trivial fix, so MEDIUM stands; the scanner's separate SSRF flag on the URL interpolation itself is indeed a false positive since `host_port` is an integer column.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-10)
