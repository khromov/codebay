# [BUG] SEGMENT regex accepts '.' and '..' as owner/repo

**File:** [`src/lib/repo-url.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/repo-url.ts#L12-L53) (lines 12, 53)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`SEGMENT = /^[A-Za-z0-9._-]+$/` (L12) matches '.' and '..', so the guard at L53 lets `https://host/owner/..` through as `{owner:'owner', repo:'..'}` with the nonsensical cloneUrl `https://host/owner/...git`. The returned `repo` is used directly as the on-disk folder name in createInstance (instances.server.ts L670), where a value of '..' collapses workspace_path up a level — see the traversal finding on that file. Filesystem-reserved names should not survive a URL parser whose output is used as a path fragment.

## Recommendation

Reject segments that are '.' or '..' (and ideally require the segment to start with an alphanumeric), independently of the sink-side hardening in createInstance.

## Revalidation

**Verdict:** true-positive

The regex claim is exactly right — I confirmed in isolation that `/^[A-Za-z0-9._-]+$/` matches both '.' and '..', so the guard at repo-url.ts:53 passes them through as owner/repo. The finding's stated PoC is wrong, however: `new URL('https://host/owner/..')` normalises dot-segments per WHATWG, yielding `pathname === '/'`, which makes `parseRepoUrl` return null. I looked for inputs that do survive and found three — the scp branch (`git@host:owner/..`, matched at line 22 with no URL normalisation), the schemeless branch (`host.com/owner/..`, line 40), and even the URL branch via `https://host/owner/...git`, where `pathname` stays `/owner/...git` and the `.replace(/\.git$/i,'')` at line 49 turns it into `/owner/..`. All three return `repo: '..'`, so the defect is reachable; only the example is inaccurate. The sink is as described: `folderName = parsedRepo?.repo` (instances.server.ts:670) feeds `workspace_path: join(INSTANCES_DIR, id, folderName)` (676), and `join` collapses '..' so `workspace_path` becomes `INSTANCES_DIR` itself. I then chased the blast radius and it is narrower than the write-up implies: `deleteInstance` rm's `join(INSTANCES_DIR, id)` (950), not `workspace_path`, so there is no destructive delete; and `git clone <url> <dest>` refuses a non-empty existing directory, so the clone normally just fails. The residual effects are a collapsed workspace path shared across instances (which also collides the `builtImages` path hash) and, on a never-populated INSTANCES_DIR, a repo planted directly in it. There is also no privilege gain — `createInstance`'s caller can already pass an arbitrary absolute host path as `source`, which the threat model documents. So: real, reachable, correctly classified as a hardening defect at BUG severity, and the recommendation (reject '.'/'..' at the parser independently of sink-side hardening) is the right fix.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
