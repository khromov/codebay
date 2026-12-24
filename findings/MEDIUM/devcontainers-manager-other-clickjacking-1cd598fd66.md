# [MEDIUM] No framing protection on the UI or the proxied IDE

**File:** [`src/index.ts`](https://github.com/khromov/codebay/blob/deepsec/src/index.ts#L55-L64) (lines 55, 63, 64)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-clickjacking`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

Neither the app nor Mochi emits X-Frame-Options or a CSP frame-ancestors directive - I grepped both trees and src/shell.html, which carries only charset and viewport meta tags. Any website can therefore frame /, /settings, /instances/:id and, notably, /p/:id/* - the same-origin proxy that serves a full code-server IDE (and in terminal mode a live ttyd shell) with --auth none behind the gate. With no password set (the default), a malicious page can overlay decoy UI on an invisible frame and clickjack the operator into the destructive settings actions (shutdown, which deletes every instance and the whole DATA_DIR; rebuildAllNoCache; the token fields) or into keystrokes/clicks landing in the sandbox terminal. The app only ever frames the proxy from its own origin (AppShell.svelte mounts the iframes same-origin), so a restrictive policy is a drop-in change.

## Recommendation

Add Content-Security-Policy: frame-ancestors 'self' (and X-Frame-Options: SAMEORIGIN for older agents) to every HTML response - the existing themeHandle in theme.server.ts is already a per-response hook and is a natural place. A baseline X-Content-Type-Options: nosniff and Referrer-Policy: same-origin are worth adding in the same pass.

## Revalidation

**Verdict:** true-positive

The missing control is real. I grepped src/, public/, src/shell.html and all of node_modules/mochi-framework/src for X-Frame-Options, frame-ancestors, Content-Security-Policy, nosniff and Referrer-Policy: the only hits are nosniff inside Mochi's image endpoint and dev email viewer, nothing on page responses. shell.html carries only charset/viewport meta. themeHandle (theme.server.ts) is a per-response transformPage hook that adds no headers, confirming it is the natural insertion point. So every manager page and the whole `/p/:id/*` proxy surface are framable by any origin, and proxyHttp passes upstream headers through verbatim, so framing protection depends entirely on whatever code-server/ttyd happen to send. I must flag one overstatement in the description, though: the specific chain it names — clickjacking the operator into shutdown or rebuildAllNoCache — is substantially blocked, because those are gated by client-side `confirm()` dialogs (SettingsView.svelte:973 for shutdown, :560 for rebuildAllNoCache, :448 for mcpRegenerateToken, DashboardView.svelte:92/96/142 for the delete paths), and a framing page cannot overlay or suppress a native browser dialog. What survives is still real: the many non-confirmed toggle actions (workspaceUploadToggle, mcpToggle, customEndpointToggle, the advanced escape hatches), a pre-hydration plain form submit that never runs the confirm, and keystroke/drag redirection into a framed code-server editor or ttyd shell. Given that the framed surface includes a live shell and the fix is a one-line header in an existing hook, MEDIUM is a fair call for a genuinely absent control.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
