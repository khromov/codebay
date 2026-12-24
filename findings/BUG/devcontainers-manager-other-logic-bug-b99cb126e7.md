# [BUG] Deleted instance leaves the details page with stale armed controls and a permanent 1 Hz WebSocket reconnect loop

**File:** [`src/pages/Instance.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/pages/Instance.svelte#L13) (lines 13)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

Two halves, both in the view Instance.svelte hydrates.

(1) `src/components/InstanceView.svelte:74-77` folds the stream's instance list with `const found = msg.data.find(i => i.id === id); if (found) instance = found;` — when the id disappears (the instance was deleted from the dashboard, another tab, or the MCP control plane), `instance` is never cleared. The page keeps rendering the last-known snapshot as live, so `status === 'running'` stays true and the "Restart container" form (`:225`), "Open in new tab" (`:230`) and the port add/remove buttons stay armed; clicking one issues `POST /api/instances/<deleted-id>/rebuild` (or `/ports`) against a row that no longer exists, surfacing a raw 400 instead of a "this instance is gone" state.

(2) `src/live.ts:21-24` reconnects on every close with a flat `setTimeout(connect, 1000)` — no backoff, no jitter, no attempt cap — despite the module comment at `:3-4` claiming "hence the backoff loop". The logs upgrade callback returns `false` once `getInstance(id)` is null (`src/routes.ts:752-753`), so for a deleted instance the handshake fails, `onclose` fires, and the tab hammers the manager once per second for as long as it stays open. The same loop runs for `/api/stream` whenever `wsUpgradeAllowed` rejects (`src/routes.ts:601`) — e.g. after the operator sets or changes `BASIC_AUTH_PASSWORD`, every already-open tab retries at 1 Hz indefinitely.

## Recommendation

Clear `instance` (and render a "this sandbox no longer exists" state that disables the mutating controls) when the id is absent from an `instances` frame. In `live.ts`, make the reconnect genuinely exponential with jitter and a cap, and stop retrying after a rejected upgrade (4xx) rather than treating it like a transient drop.

## Revalidation

**Verdict:** true-positive

Both halves verified, and correctly filed as a bug rather than a vulnerability. (1) InstanceView.svelte:76-77 is exactly `const found = msg.data.find((i) => i.id === id); if (found) instance = found;` and I read the whole file: line 77 is the only assignment to `instance`, so a vanished id leaves the last snapshot in place permanently. `instance?.status === 'running'` at :224 therefore keeps the Restart form (:225) and 'Open in new tab' (:230) rendered, and the ports add/remove controls at :289-319 are not status-gated at all, so they stay armed too. Clicking through confirms the described outcome: rebuildInstance (instances.server.ts:826-828) throws 'Instance not found', which the enhanced form surfaces as restartError via fail(400), and apiPost to /api/instances/:id/ports surfaces portError — a raw 400 message rather than a 'this sandbox is gone' state. (2) live.ts:21-24 is a flat `setTimeout(connect, 1000)` on every close with no backoff, jitter or attempt cap, directly contradicting its own module comment at :3-4 ('hence the backoff loop'). For a deleted instance the logs upgrade callback returns false (routes.ts:752-753, since getInstance is null), and Mochi.ts:1029-1034 turns a false upgrade into an HTTP 400 — a permanent rejection the client treats as a transient drop, so an open tab retries at 1 Hz forever. The same loop runs against /api/stream whenever wsUpgradeAllowed rejects (routes.ts:601), e.g. after BASIC_AUTH_PASSWORD is set or changed under already-open tabs. No security impact beyond self-inflicted request noise on a single-user local tool, so BUG is the right severity; the described defects are real as written.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-01)
