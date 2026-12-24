# [HIGH] Container-controlled editor surface runs same-origin with the control plane (no iframe sandbox, no CSP)

**File:** [`src/pages/App.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/pages/App.svelte#L23) (lines 23)
**Project:** devcontainers-manager
**Severity:** HIGH  •  **Confidence:** high  •  **Slug:** `other-trust-boundary-violation`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

App.svelte hydrates AppShell.svelte, which mounts each instance's editor in an iframe whose src is the same-origin reverse-proxy path (`src/components/AppShell.svelte:492-498`; `ideUrl()` in `src/types.ts:158-163` returns `/p/<id>/`). The iframe has only `bind:this`, `src`, `title`, `allow` and `onload` — no `sandbox` attribute — and the app sets no Content-Security-Policy, X-Frame-Options or frame-ancestors anywhere (`src/shell.html`, `src/index.ts:55-95`; `proxy.server.ts:86-94` copies upstream headers verbatim and adds none).

The proxied upstream is inside the sandbox: `proxy.server.ts:141-152` forwards to `127.0.0.1:<host_port>`, which Docker publishes from the container's code-server/ttyd port. Anything with shell access in that container — which is the product's whole purpose, and which by default runs Claude Code with `--dangerously-skip-permissions` (`src/types.ts:76`) or an MCP-driven `claude -p` run — can replace or augment what answers on that port, or exploit code-server's own renderers (VS Code normally isolates webviews on a separate `vscode-webview://` origin, which this proxy collapses into the manager's origin).

Attack scenario: an agent (or a prompt-injected agent, or a malicious cloned repo) serves one HTML page on port 8080 inside its own sandbox. The operator opens that instance's IDE tab — the normal workflow — and the page executes at the manager's origin, where it can: (1) `fetch('/settings')` and parse the `<script type="application/json" id="mochi-props-N">` block to steal `mcpToken` (`src/routes.ts:247`), which is exempt from Basic Auth and grants the full MCP control plane over every sandbox; (2) issue authenticated mutations, because the CSRF guard only needs the `x-codebay-request` header that a same-origin script can set freely (`src/lib/auth.server.ts:93-99`) and Basic Auth credentials are attached automatically — e.g. `POST /api/instances {sourcePath: '/Users/<victim>'}` copies an arbitrary host directory into a workspace the attacker then reads through its own IDE (host file disclosure: SSH keys, cloud credentials), `GET /api/browse?path=/` enumerates the host filesystem, `/api/instances/:id/delete` destroys other sandboxes; (3) read `window.top`'s DOM (host paths, instance list) and POST `/settings?/shutdown`, which deletes the database.

This escalates container-level code execution into host filesystem read and control of every other sandbox — beyond the documented container trust boundary. Note the design tension: AppShell.svelte:245-259 deliberately reaches into `frames[id].contentWindow` to install the Alt+1-9 key bridge, and AppShell.svelte:200 calls `contentWindow.location.replace`, so same-origin is currently relied upon.

## Recommendation

Serve each instance from a distinct origin rather than the manager's — e.g. a wildcard host (`<id>.localhost:<PORT>`) or a per-instance port fronted by its own token — so the browser's same-origin policy, not the container, is what contains the editor; then drop the cross-document `contentWindow` key bridge (forward shortcuts over a `postMessage` channel with an explicit origin check instead). As immediate partial hardening: send a restrictive CSP (including `frame-ancestors 'self'`) on the manager's own page routes, strip `Set-Cookie`/`Content-Security-Policy` from proxied responses, and scope the app password cookie/credential surface so a framed document cannot reach `/api/` and `/settings`.

## Revalidation

**Verdict:** true-positive

Every link in the chain verifies. `ideUrl()` (types.ts:158-163) returns the same-origin path `/p/<id>/`; the iframe at AppShell.svelte:492-498 carries only bind:this/src/title/allow/onload with no `sandbox` attribute; and a grep for content-security-policy, x-frame-options, frame-ancestors and sandbox= across src/ and bin/ returns nothing — shell.html sets no meta CSP, index.ts adds no headers, themeHandle only rewrites the <html> tag, and proxyHttp (proxy.server.ts:86-94) copies upstream headers and adds none. The upstream really is container-controlled: devcontainer.server.ts:320 launches `nohup code-server --bind-addr 0.0.0.0:8080 --auth none` from a postStartCommand as the remote user, so anything with shell access in the sandbox (the product's entire purpose; Claude Code runs there with --dangerously-skip-permissions per types.ts:76) can pkill it and bind 8080 itself, or front it with a script-injecting proxy. The health probe is a plain HTTP reachability check, so it still passes. Once the operator opens the IDE tab — the normal workflow — that document executes at the manager's origin, and I confirmed each asserted capability: api.ts sets the `x-codebay-request` header from ordinary same-origin JS, so auth.server.ts:93-99's CSRF guard is no obstacle; same-origin fetch auto-attaches cached Basic credentials; `/api/browse` is a plain GET with no guard at all (routes.ts:571); `POST /api/instances` accepts any absolute `sourcePath`; and `mcpToken` is serialized into the /settings hydration props whenever MCP is enabled (routes.ts:247). A same-origin POST to `/settings?/shutdown` also passes Mochi's origin check and reaches deleteDatabaseAndShutdown(). This is not on the known-false-positive list: the documented stance is that the container is the trust boundary, and this breaks out of it to host-filesystem read, cross-sandbox control and MCP-token theft. The finding is also honest about the remediation cost — AppShell.svelte:200 and :245-259 deliberately reach into `contentWindow`, so same-origin is load-bearing today. HIGH is correct.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-09)
