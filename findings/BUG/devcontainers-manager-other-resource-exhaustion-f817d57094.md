# [BUG] Upload size cap is enforced only from the client-supplied Content-Length; a chunked or non-numeric header skips it and the write loop never checks the cap

**File:** [`src/lib/uploads.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/uploads.server.ts#L154-L123) (lines 154, 155, 118, 123)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-resource-exhaustion`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

The 413 branch is the only place `UPLOAD_MAX_BYTES` is enforced in application code, and it trusts a client header:

  const len = Number(request.headers.get('content-length') ?? '0');
  if (len > UPLOAD_MAX_BYTES) return apiError(413, ...);

Two gaps. First, a request with no `Content-Length` (chunked transfer-encoding, or a `fetch` with a `ReadableStream` body) yields `Number('0')` → `0`, so the check passes regardless of how many bytes follow. Second, `Number('abc')` is `NaN`, and `NaN > UPLOAD_MAX_BYTES` evaluates to `false` — a garbage header skips the check rather than failing it.

`saveUpload` then streams the body straight to disk (L118-126). It accumulates `written` for the response payload but never compares it against `UPLOAD_MAX_BYTES`, so there is no second line of defense: the loop writes until the client stops sending. The declared intent at L17-18 — "App-level ceiling, independent of Bun's `maxRequestBodySize` — kept in one place so they can't drift" — is not met, since the app-level ceiling is skippable and only Bun's framing-layer limit (which the handler bypasses by consuming `request.body` as a stream rather than buffering) would remain.

Impact is host disk exhaustion under `DATA_DIR` by an authenticated caller, which also strands every instance sharing that volume. Not remotely triggerable without the `x-codebay-request` header, so this is a robustness bug rather than an unauthenticated DoS.

## Recommendation

Enforce the cap where the bytes actually arrive: inside the `for await` loop, add `if (written + chunk.byteLength > UPLOAD_MAX_BYTES) throw new Error('too large')` before writing, letting the existing catch block close and unlink the partial file; have the route map that error to 413. Keep the Content-Length pre-check as a cheap fast path, but write it as `Number.isFinite(len) && len > UPLOAD_MAX_BYTES` so a non-numeric header cannot slip past.

## Revalidation

**Verdict:** true-positive

Both gaps are exactly as stated. The route's only enforcement is `const len = Number(request.headers.get('content-length') ?? '0'); if (len > UPLOAD_MAX_BYTES) …` (L154-155): a chunked request or a `fetch` with a `ReadableStream` body carries no `Content-Length`, so `Number('0')` is 0 and the branch is skipped, and a non-numeric header yields `NaN`, where `NaN > 268435456` is `false` — a garbage header skips the check rather than failing it. `saveUpload` then streams `request.body` straight to the file handle (L118-126), accumulating `written` purely for the response payload and never comparing it to `UPLOAD_MAX_BYTES`, so there is no second line of defense; the declared intent at L17-18 ("App-level ceiling, independent of Bun's `maxRequestBodySize`") is not met. I confirmed the only remaining backstop is `maxRequestBodySize: UPLOAD_MAX_BYTES` in index.ts:61 — set to the *same* 256 MiB number, and whether Bun enforces it for a chunked body consumed as a stream rather than buffered I could not establish from the source available here, so the worst case is an unbounded write under `DATA_DIR`. Impact stays BUG rather than higher: the route needs the `x-codebay-request` header plus Basic Auth when a password is set, and because the inbox is never pruned an authenticated caller can exhaust the same disk with a sequence of sub-cap uploads anyway — this is a cap that does not work, not a new unauthenticated DoS. The suggested fix (check inside the `for await` loop, letting the existing catch close+unlink, and write the pre-check as `Number.isFinite(len) && len > UPLOAD_MAX_BYTES`) is the right shape.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
