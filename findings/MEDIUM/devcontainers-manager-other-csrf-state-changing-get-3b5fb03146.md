# [MEDIUM] `/api/browse` is a state-mutating GET that neither CSRF guard covers

**File:** [`src/components/FolderBrowser.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/components/FolderBrowser.svelte#L87) (lines 87)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-csrf-state-changing-get`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The picker reaches the host-directory browser with `GET /api/browse?path=<absolute host path>` (line 87). The handler (src/routes.ts:571-577) has no method check and calls `browse()`, which `stat`s and `readdir`s the attacker-named directory, runs `findDevcontainerConfig()` on every subdirectory, and then PERSISTS the path with `setOption(LAST_VIEWED_FOLDER, target)` (src/lib/picker.server.ts:56).

Because it is a GET, it is covered by neither CSRF layer: `basicAuth`'s header check only fires for `MUTATING_METHODS` (src/lib/auth.server.ts:8, 94-96) and Mochi's Origin check only fires for `DEFAULT_PROTECTED_METHODS` (runtime/csrf.ts:26, 102-104). With `BASIC_AUTH_PASSWORD` unset — the documented default for local use — any page the operator visits can therefore drive it cross-site with `fetch(url, {mode:'no-cors'})` or an `<img>`/`<script>` tag.

Impact is limited but real: the server's persisted picker state is changed by a third-party page (the next 'Pick a folder' opens wherever the attacker chose, which can mislead the operator into selecting an unintended folder for an instance), and the endpoint is a cheap filesystem-walk amplifier — pointing it at a very large tree or a network mount costs one opaque request. The response body itself is not readable cross-origin, so directory contents are not directly disclosed, though success/failure timing is a weak existence oracle for host paths.

## Recommendation

Either restrict `/api/browse` to GET requests that carry the `x-codebay-request` header (the client already sends it via `apiFetch`), or split the side effect out: make `browse()` read-only and persist the last-viewed folder from an explicit POST. Adding `Sec-Fetch-Site: same-origin` / `Origin` validation for this route would also close it.

## Revalidation

**Verdict:** true-positive

Verified end to end. `src/components/FolderBrowser.svelte:87` builds `GET /api/browse?path=…`; the route at `src/routes.ts:571-577` is a bare `Mochi.api` with no method check and calls `browse()` directly. `browse()` (src/lib/picker.server.ts:29-67) `stat`s the caller-named path, `readdir`s it, runs `findDevcontainerConfig()` on every subdirectory, and at line 56 persists `setOption(LAST_VIEWED_FOLDER, target)` — a genuine server-state mutation reachable by GET. Neither CSRF layer covers it: `basicAuth`'s `x-codebay-request` requirement is gated on `MUTATING_METHODS = {POST,PUT,PATCH,DELETE}` (auth.server.ts:8, 93-99), and Mochi's origin check returns `null` for any method outside `DEFAULT_PROTECTED_METHODS` (node_modules/mochi-framework/src/runtime/csrf.ts:26, 102-104) — and `KIND_POLICY.api.csrf` is true but irrelevant for GET. With `BASIC_AUTH_PASSWORD` empty (config.server.ts:79, the documented default) `basicAuth` returns `resolve(event)` at line 101, so a drive-by page can fire `fetch('http://localhost:6969/api/browse?path=/', {mode:'no-cors'})` or an `<img src>` and change the persisted picker folder. I confirmed the impact ceiling the finding claims: there are no `Access-Control-Allow-*` headers anywhere in the app or the framework, and the JSON body is not script-parseable, so the directory listing itself is not disclosed cross-origin — the realistic harm is the persisted picker state (misleading the operator's next 'Pick a folder'), a cheap filesystem-walk amplifier, and a weak latency oracle. The recommendation is also sound: `apiFetch` (src/api.ts:14-20) already attaches `X-Codebay-Request` to every call including GETs, so requiring the header here needs no client change. Keeping MEDIUM since no lower security tier exists in the schema, though the impact sits at the low end of it.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-23)
