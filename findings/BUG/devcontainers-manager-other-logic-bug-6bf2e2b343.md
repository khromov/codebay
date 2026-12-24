# [BUG] Normalisation silently rewrites the clone target: deep paths truncated and ports dropped

**File:** [`src/lib/repo-url.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/repo-url.ts#L36-L55) (lines 36, 48, 55)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

cloneUrl is rebuilt from only the first two path segments and the bare hostname (L48-55), and the port from the parsed URL is discarded (L36 takes url.hostname, never url.port). Dropping trailing segments is deliberate for pasted GitHub tree URLs (there is a test for it), but it is applied unconditionally, so a nested GitLab group URL — `https://gitlab.com/group/subgroup/repo` — normalises to `https://gitlab.com/group/subgroup.git`, i.e. the user asks for one repository and Codebay clones a DIFFERENT one (or fails, after the instance row and host port have already been allocated). Likewise `https://git.example.com:8443/o/r` becomes `https://git.example.com/o/r.git`, silently targeting port 443 on that host. Because createInstance overwrites `source` with cloneUrl, the wrong URL is what gets persisted and shown in the recent-folders list.

## Recommendation

Preserve the port, and only truncate on recognised web-UI markers (`/tree/`, `/blob/`, `/-/tree/`, …) rather than on segment count; otherwise keep the full path so nested-group hosts clone correctly.

## Revalidation

**Verdict:** true-positive

Both halves verified in the current code. `cloneUrl` is rebuilt at repo-url.ts:55 from only `segments[0]` and `segments[1]` after the split at 48-52, and the host comes from `url.hostname` at line 36 — I checked in isolation that `new URL('https://git.example.com:8443/o/r')` exposes `port: '8443'` while `hostname` omits it, so the port is silently discarded and the clone retargets 443. The truncation is deliberate for GitHub web-UI URLs (repo-url.isolated.test.ts:34-38 asserts `/tree/main` is dropped) but is applied unconditionally with no marker check, so `https://gitlab.com/group/subgroup/repo` normalises to `https://gitlab.com/group/subgroup.git` — nested GitLab/self-hosted groups are extremely common, and the user either clones a different repository or gets a failure after an instance row and host port have already been allocated. I confirmed the persistence claim too: createInstance overwrites `source = parsedRepo.cloneUrl` (instances.server.ts:665) and then `recordFolder(source, …)` (695) stores the rewritten URL, so the recent-folders list offers the wrong target back to the user, and `cloneRepo` re-parses `source` and clones `parsed.cloneUrl` (git.server.ts:57, 76). The one point of genuine ambiguity is intent: `ParsedRepo.cloneUrl`'s doc comment says 'Normalized to https://<host>/<owner>/<repo>.git regardless of the input form', which arguably sanctions the host-without-port shape. But no test or doc covers the port, and silently cloning from a different port or a different repository is wrong behaviour whatever the intent — so BUG, with the fix being to narrow the truncation to recognised web-UI markers and keep the port, as recommended.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
