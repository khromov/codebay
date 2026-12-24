# [BUG] `atob()` yields latin-1, so a non-ASCII BASIC_AUTH_PASSWORD can never authenticate despite the challenge advertising charset=UTF-8

**File:** [`src/lib/auth.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/auth.server.ts#L19-L71) (lines 19, 61, 71)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The challenge at L19 advertises `charset="UTF-8"`, so browsers base64-encode the *UTF-8 bytes* of `user:pass`. `credentialsOk` decodes with `atob` (L61), which maps each byte to one UTF-16 code unit — producing a latin-1 mojibake string rather than the original text. `timingSafeEqualStr` then hashes that against the real `BASIC_AUTH_PASSWORD` string (L70-71).

For `BASIC_AUTH_PASSWORD=pässwörd`, the browser sends base64 of the 10 UTF-8 bytes; `atob` returns the 10-character string `pÃ¤sswÃ¶rd`, whose SHA-256 differs from that of the 8-character `pässwörd`. The compare can never succeed, so the operator is locked out of the UI, the APIs, and every proxied code-server with no diagnostic beyond a repeated 401 challenge. The same applies to `BASIC_AUTH_USERNAME`.

This fails closed, so it is a availability/usability bug rather than a bypass — distinct byte sequences still map to distinct latin-1 strings, so no two different passwords collide.

## Recommendation

Decode as UTF-8: `const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')` (or `new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)))`), keeping the try/catch. Note `Buffer.from(..., 'base64')` is lenient about invalid input, so also verify the decoded value contains a `:` as it already does at L65-66.

## Revalidation

**Verdict:** true-positive

Confirmed end to end. The challenge advertises `charset="UTF-8"` (auth.server.ts:19), so an RFC 7617-conformant browser base64s the UTF-8 bytes of `user:pass`. `credentialsOk` decodes with `atob` (line 61), which maps each byte to one UTF-16 code unit — a latin-1 'binary string', not the original text. `timingSafeEqualStr` then hashes that JS string with `Bun.SHA256.hash(a, 'hex')` against the `BASIC_AUTH_PASSWORD` string (crypto.server.ts), so for `pässwörd` it compares SHA-256 of the 10-char mojibake `pÃ¤sswÃ¶rd` against SHA-256 of the 8-char original and can never match; the same applies to `BASIC_AUTH_USERNAME`. Two details corroborate that this is an untested blind spot rather than a deliberate choice: the test helper builds headers with `btoa(...)` (auth.isolated.test.ts:37), which throws on any non-latin1 character, so non-ASCII credentials are unreachable from the suite; and `src/lib/osc52.ts:13` already uses the correct `Uint8Array.from(atob(x), c => c.charCodeAt(0))` idiom, so the codebase knows it. I agree with the finding's own classification: the byte→char mapping is injective, so no two distinct passwords collide and nothing is bypassed — it fails closed, locking the operator out of the UI, the APIs and every proxied code-server with nothing but a repeated 401 to go on. Availability/usability bug, BUG severity is correct, and the recommended `Buffer.from(..., 'base64').toString('utf8')` plus keeping the `:`-presence check is the right fix (Buffer's base64 parsing is lenient, so the existing separator check matters more afterwards).

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
