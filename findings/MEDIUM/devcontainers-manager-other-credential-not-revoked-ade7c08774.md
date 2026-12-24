# [MEDIUM] Disabling the MCP server does not revoke its bearer token, but the UI presents it as revoked

**File:** [`src/pages/Settings.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/pages/Settings.svelte#L74-L124) (lines 74, 124)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-credential-not-revoked`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`setMcpEnabled()` persists the flag and never clears the token (`src/lib/mcp-auth.server.ts:19-22`): `if (enabled) getMcpToken();` — the disable branch leaves `mcp_token` in the `options` table untouched. The UI, however, presents disabling as revocation: the SSR prop is `mcpToken: mcpEnabled() ? getMcpToken() : ''` (`src/routes.ts:247`) and the toggle action returns `token: enabled ? getMcpToken() : ''` (`src/routes.ts:386`), so the token field blanks out the moment MCP is switched off.

Attack scenario: an operator notices unexpected MCP activity (or hands the machine to someone else, or suspects the token leaked — a plausible route being the same-origin iframe escape, where a container reads `mcpToken` straight out of the `/settings` hydration payload) and turns MCP off, reasonably believing the credential is gone because the UI now shows nothing. Later they re-enable MCP and the *same* bearer token is restored verbatim, silently re-authorizing whoever captured it to the full control plane (create sandboxes, exec arbitrary commands, read/write workspace files, push branches, open PRs) — with no indication the credential was never rotated. `/mcp` does 404 while disabled (`src/mcp/routes.server.ts:21`), so there is no live bypass; the defect is that the only real rotation is the separate Regenerate button, which an operator who just "turned it off" has no reason to press.

## Recommendation

Rotate or delete `mcp_token` in the disable branch of `setMcpEnabled()` (and mint a fresh one on re-enable), so "off" means revoked; if preserving the token across toggles is intentional, say so in the UI next to the toggle and show the retained token's fingerprint rather than a blank field.

## Revalidation

**Verdict:** true-positive

Code-accurate on every point. mcp-auth.server.ts:19-22 is `setOption(MCP_ENABLED_KEY, ...); if (enabled) getMcpToken();` — the disable path provably never touches MCP_TOKEN_KEY, and getMcpToken() (:33-39) returns the persisted value on the next read, so re-enabling restores the identical bearer token. The presentation half checks out too: routes.ts:247 sends `mcpToken: mcpEnabled() ? getMcpToken() : ''` at SSR and :386 returns `token: enabled ? getMcpToken() : ''` from mcpToggle, while SettingsView.svelte:437-441 wires onSuccess to blank mcpTokenValue and :1413 hides the whole token block behind `{#if mcp}`. So the deliberate choice is to blank a credential that is still live in the options table. I confirmed there is no live bypass while disabled — mcp/routes.server.ts:21 returns 404 before mcpAuthOk is ever consulted — which the finding states correctly rather than overclaiming. The one place I would soften its wording: the UI never literally says 'revoked'; the field disappears because the entire MCP configuration section is conditional. But the inference an operator draws is the same, and the only real rotation path is the separate Regenerate button, whose own confirm text ('any agent already configured with the current token will stop working') is what signals rotation semantics. Impact is conditional on a prior leak plus an off/on cycle, which is why this is not HIGH; but README itself warns that anything holding this token can create containers and run agents with the operator's GitHub and Claude credentials, so 'off should mean revoked' is a legitimate expectation and the fix is two lines. MEDIUM is defensible and I leave it unchanged.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
