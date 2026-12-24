# [HIGH] Proxy serves container-controlled responses on the manager's own origin, giving sandbox code full manager-API access

**File:** [`src/lib/proxy.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/proxy.server.ts#L68-L141) (lines 68, 86, 90, 141)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** medium  •  **Slug:** `xss`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

proxyHttp forwards the upstream's status, headers and body verbatim (L86-94: only content-encoding/transfer-encoding/content-length are dropped — content-type, set-cookie and CSP are passed through) from `http://127.0.0.1:<host_port>` (L68), and the mount point `/p/:id/*` (L141) is the SAME ORIGIN as the manager UI and its `/api/*` routes.

The upstream is not trustworthy: `host_port` maps to port 8080 inside the container, and the container owns that port. A malicious repo's `postCreateCommand`, or any command an agent run executes, can kill code-server and bind its own HTTP server there (the launcher is explicitly a no-op when the port is already answering — devcontainer.server.ts L319-321). From then on every request to `/p/<id>/...` returns attacker HTML/JS from the manager's origin. The IDE route mounts exactly that URL in an iframe as soon as the `codeServerAccessible` health probe passes, so merely opening the sandbox executes it.

From there the attacker's script is same-origin with the manager: it can set the `x-codebay-request` header itself (the CSRF guard in auth.server.ts L93-99 only stops *cross-origin* callers), and the browser attaches the cached Basic credentials automatically. That yields the whole authenticated API — `/api/browse` (enumerate host directories), `POST /api/instances` with an arbitrary host path or a repo URL carrying `initializeCommand` (host RCE, see devcontainer.server.ts), `/api/instances/:id/delete`, the Settings form actions (which expose `mcpToken`), and `window.parent` of the dashboard. It also collapses the origin isolation code-server normally relies on for webviews.

## Recommendation

Give each instance its own origin (per-instance subdomain or a distinct port with its own capability token) so proxied content is never same-origin with the manager. If same-origin must stay, stop relying on a header-only CSRF check for mutating APIs (require a token the sandbox cannot read), sandbox the IDE iframe, and inject a restrictive CSP plus `X-Content-Type-Options` on proxied HTML responses.

## Revalidation

**Verdict:** true-positive

Verified in full. `proxyHttp` (L86-94) copies the upstream's status and headers and deletes only `content-encoding`/`transfer-encoding`/`content-length` — `content-type`, `set-cookie` and any CSP pass through — streaming the body from `http://127.0.0.1:<host_port>`, mounted at `/p/:id/*` (L141), which is the manager's own origin. The upstream is container-controlled: `codeServerLaunch` is explicitly a no-op when 8080 already answers (`(exec 3<>/dev/tcp/127.0.0.1/8080) 2>/dev/null || nohup code-server ...`, devcontainer.server.ts:319-321), and `relaunchSurface` only relaunches when `!surfaceAccessible(row.host_port)` — while `surfaceAccessible` (health.server.ts:23-31) treats *any* HTTP response as healthy. So in-container code can kill code-server, bind its own listener, and the health probe, the launcher guard and `codeServerAccessible` all read green. `AppShell.svelte:492-498` then mounts `<iframe src={ideUrl(inst)}>` — `/p/<id>/` — with no `sandbox` attribute, and I confirmed by grep that the app emits no `Content-Security-Policy` or `X-Frame-Options` anywhere. From inside that frame the attacker's script is same-origin: it can set `x-codebay-request` itself (auth.server.ts:93-99 only blocks cross-origin callers, which cannot set a custom header without a preflight this server never answers), Mochi's `proxy.origin`/`trustedOrigins` check passes because the Origin *is* PUBLIC_ORIGIN, and the browser auto-attaches the cached Basic credentials. That yields `/api/browse` over the host filesystem, `POST /api/instances` with a malicious repo URL (chaining into F1's host RCE), `/api/instances/:id/delete`, the Settings SSR props which deliberately carry `mcpToken`, every other instance's proxy and API, and `window.parent`. The incremental gain is largest in exactly the hardened deployment (a password set), because the container never learns the password but the browser supplies it. HIGH is correct; the 'xss' slug understates it — this is a same-origin confused-deputy / sandbox-escape.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-10)
