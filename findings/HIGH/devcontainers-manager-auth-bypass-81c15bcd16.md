# [HIGH] No Host-header validation: DNS rebinding defeats the CSRF guard that is the sole protection in the default no-password config

**File:** [`src/index.ts`](https://github.com/khromov/codebay/blob/deepsec/src/index.ts#L57-L75) (lines 57, 64, 69, 75)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `auth-bypass`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

Nothing validates the inbound Host header. The two defenses that are supposed to hold when BASIC_AUTH_PASSWORD is unset both compare attacker-supplied values against each other: auth.server.ts:31-39 wsOriginOk checks new URL(origin).host === request.headers.get('host'), and auth.server.ts:93-99 requires an x-codebay-request header that a cross-origin page cannot set without a preflight this server never answers. Under DNS rebinding - the operator visits a page on http://evil.test:6969 whose DNS then re-resolves to 127.0.0.1 - the browser considers the attacker's script same-origin with the manager: Origin and Host both read evil.test:6969 so wsOriginOk passes, and same-origin requests need no preflight, so the script sets x-codebay-request freely and can read every response. Mochi's origin CSRF check does not help: csrf.ts:102-107 skips any non-form content type, so JSON /api/ routes are unchecked. The result is full authenticated-equivalent API access with no password: POST /api/instances with a sourcePath pointing at an attacker-controlled Git repo boots a devcontainer whose own postCreateCommand runs arbitrary code in a container that the injections then load with the operator's gh token and Claude credentials; /api/browse enumerates the host filesystem; the mcpToken is readable from the /settings HTML (routes.ts:247) and unlocks the MCP control plane's exec tools. auth.server.ts:76-78 states the CSRF guard is 'the only thing between a malicious page and the destructive endpoints' on an unauthenticated localhost server - rebinding is precisely the case it does not cover. Setting a password mitigates this, since the browser will not attach cached Basic credentials to a different origin-host.

## Recommendation

Add a Host/:authority allowlist as the first step of the basicAuth handle: reject any request whose Host is not loopback (127.0.0.1:<PORT>, [::1]:<PORT>, localhost:<PORT>) or an explicitly configured PUBLIC_ORIGIN/TRUSTED_ORIGINS host. This is the standard defense for localhost-bound services and costs nothing. Consider also refusing to start without a password when any non-loopback bind is requested.

## Revalidation

**Verdict:** true-positive

I grepped both the app and mochi-framework for inbound Host validation and found exactly one read of the header — auth.server.ts:35, inside wsOriginOk, which compares `new URL(origin).host` against `request.headers.get('host')`, i.e. two values the attacker controls together. There is no allowlist anywhere; Mochi's only `allowedHosts` is in its image loader, unrelated. I confirmed both halves of the claimed bypass. First, csrf.ts:102-107 returns null for any non-form content type, so every JSON `Mochi.api` route is outside Mochi's origin check (and I verified `middleware`/basicAuth does wrap api routes at Mochi.ts:976, so the only gate on them is the app's own guard). Second, auth.server.ts:93-99 requires `x-codebay-request` only to defeat cross-origin browsers — under rebinding the request is same-origin from the browser's view, so no preflight is needed and the script sets it freely and reads every response. With `BASIC_AUTH_PASSWORD` unset (config.server.ts:79, the documented default, and per project memory this user's actual posture) the gate short-circuits at auth.server.ts:101. The reachable surface is total: `POST /api/instances`, `GET /api/browse`, every `/api/instances/:id/*` mutation, the `/p/:id/*` proxy that fronts code-server/ttyd, and `/settings` HTML — I confirmed mcpToken from routes.ts:247 is rendered into a DOM input at SettingsView.svelte:1430, so it is readable. One honest caveat: Chrome's Local Network Access gating partially mitigates public→loopback rebinding, and the attacker cannot simply have the hostname resolve to 127.0.0.1 from the first request (the browser would then fetch the manager's own page, not theirs). But Firefox and Safari implement no equivalent, and Host validation is the canonical fix precisely because browser-side mitigations are partial and inconsistent. HIGH stands.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
