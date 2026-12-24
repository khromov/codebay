# [BUG] /api/browse enumerates arbitrary host directories and persists state on a GET, escaping the CSRF guard

**File:** [`src/routes.ts`](https://github.com/khromov/codebay/blob/deepsec/src/routes.ts#L571-L573) (lines 571, 573)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-state-mutating-get`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The route has no method guard at all, and more importantly answers GET. auth.server.ts:93-99 only requires the x-codebay-request header for methods in MUTATING_METHODS, so a GET bypasses the CSRF guard entirely - yet picker.server.ts:56 unconditionally calls setOption(LAST_VIEWED_FOLDER, target) on every successful call. A cross-site page (an img tag pointing at http://localhost:6969/api/browse?path=/Users, or a no-cors fetch) therefore repoints the operator's persisted picker folder and forces a host-side readdir plus a findDevcontainerConfig stat per entry, with no password set by default. The JSON response is not readable cross-origin (no CORS headers are emitted anywhere), so this is a blind state-mutating CSRF and a cheap syscall-amplification primitive rather than direct host-filesystem disclosure - but it is the one /api/ route where a safe method has a persistent side effect.

## Recommendation

Reject anything but GET explicitly, and stop persisting last_viewed_folder as a side effect of a read - have the client POST the folder it wants remembered (which then picks up the CSRF header guard), or require the x-codebay-request header on this route regardless of method.

## Revalidation

**Verdict:** true-positive

The defect is real and precisely located. routes.ts:571-577 has no method guard and answers GET, while auth.server.ts:93-99 requires the x-codebay-request header only for MUTATING_METHODS (POST/PUT/PATCH/DELETE), so a GET sidesteps the CSRF guard entirely — and picker.server.ts:56 unconditionally calls `setOption(LAST_VIEWED_FOLDER, target)` on every successful browse. Mochi's own check also passes (csrf.ts:102 exits for non-protected methods). I verified basicAuth does wrap Mochi.api routes (Mochi.ts:976), but that does not save it: browsers reuse cached Basic credentials on cross-site subresource loads, which is the exact reason auth.server.ts:11-13 says 'Basic Auth alone wouldn't stop CSRF.' So a cross-site `<img src="http://localhost:6969/api/browse?path=/Users">` repoints the operator's persisted picker folder and forces a host readdir plus a findDevcontainerConfig stat per entry — I read findDevcontainerConfig (devcontainer.server.ts:507-527) and confirmed it is pure existsSync/readdirSync with no execution. I also grepped both trees for Access-Control-Allow-* and found none, confirming the response is unreadable cross-origin, so the finding's 'blind' characterisation is right. That is why I am downgrading: the achievable effect is a changed UI preference, a syscall-amplification primitive, and at most a weak timing oracle on path existence — no disclosure, no state that matters. It is a genuine state-mutating-GET CSRF worth fixing exactly as recommended, but it is the lowest-impact security item in this set, not a MEDIUM.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-10-12)
