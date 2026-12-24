# [MEDIUM] Inbox containment is validated by path, not by file descriptor: a symlink swap on `codebay-inbox` redirects the manager's writes outside the workspace

**File:** [`src/lib/uploads.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/uploads.server.ts#L110-L116) (lines 110, 112, 113, 115, 116)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `3428236+Visya@users.noreply.github.com` _(via last-committer)_

## Finding

Every guard around the inbox is a check on a *path string*, which the kernel re-resolves on each subsequent syscall. The directory component is never pinned.

`saveUpload` validates the inbox once with `lstatSync` (L110-111, correctly rejecting a symlink since `isDirectory()` is false for one). It then performs three separate operations against the same path string: `mkdirSync(inbox, {recursive:true})` (L112), `seedInboxGitignore(inbox)` → `writeFileSync(join(inbox,'.gitignore'), ..., {flag:'wx'})` (L83), and `openUnique(inbox, safe)` → `open(join(dir,candidate), 'wx')` (L65). `O_CREAT|O_EXCL` refuses to follow a symlink only at the *final* path component; the `inbox` directory component is resolved normally. `mkdirSync(..., {recursive:true})` is a silent no-op when the path is a symlink to an existing directory, and the belt-and-braces check at L115 — `resolve(inbox, safe).startsWith(inbox + sep)` — operates on the lexical string and passes unchanged.

Failure scenario: an attacker with write access to `row.workspace_path` runs `while :; do mv codebay-inbox t && ln -sfn /Users/<user> codebay-inbox && sleep 0.01 && rm codebay-inbox && mv t codebay-inbox; done`. When an upload lands during a symlinked window, `lstat` saw a real directory, `mkdir` no-ops, and both writes resolve through the link: `/Users/<user>/.gitignore` is created, and the uploaded bytes land at `/Users/<user>/<attacker-chosen-name>` — e.g. `.zshenv`, or `.claude/settings.json`, turning a workspace write primitive into host code execution on next login.

Who has that write access is exactly the ingress the threat model calls narrow and worth reading: the container itself (the workspace is a host bind mount), a prompt-injected `claude -p` run, or a `devcontainer.json` from an untrusted cloned repo. In the GHCR Docker-out-of-Docker image the manager runs as root with `DATA_DIR` bind-mounted at an identical host path, so the reachable target set is the whole host filesystem.

Preconditions: `workspace_upload_enabled` must be on (off by default) and an upload must occur while the race window is open — the attacker can hold the loop open indefinitely.

## Recommendation

Pin the directory before writing instead of re-resolving its path. Open the inbox once with `fs.promises.opendir`/`open(inbox, O_DIRECTORY | O_NOFOLLOW)` and perform `.gitignore` seeding and the upload write relative to that descriptor (`openat`-style, e.g. via `/proc/self/fd/<n>/<name>` on Linux or a `dirfd` binding). If an fd-relative write is impractical, at minimum call `realpathSync(inbox)` immediately before each `open` and assert it equals `join(realpathSync(row.workspace_path), INBOX_DIR)` — and re-assert after the handle is open via `fstat`/`st_dev`+`st_ino` comparison, so a swap mid-sequence is detected rather than followed.

## Revalidation

**Verdict:** true-positive

The TOCTOU is real and the finding's reading of each guard is correct. `lstatSync(inbox)` + `!st.isDirectory()` (L110-111) does reject a *persistent* symlink (lstat on a link reports `isDirectory() === false`), so the attacker must flip it after that check — but nothing pins the directory afterwards. `mkdirSync(inbox, {recursive:true})` is a no-op when the path is a symlink to an existing dir (Node's recursive mkdir treats EEXIST as success after a `stat`, which follows links); `resolve(inbox, safe).startsWith(inbox + sep)` (L115) is purely lexical on the unchanged string; and `open(join(dir, candidate), 'wx')` in `openUnique` (L65) gets O_EXCL protection only on the *final* component, so a symlinked `inbox` component is resolved normally. `seedInboxGitignore` → `writeFileSync(join(inbox,'.gitignore'), …, {flag:'wx'})` (L83) has the same exposure. The write access the attack needs is exactly the ingress the threat model calls narrow: `row.workspace_path` is a host directory bind-mounted into the container (instances.server.ts:724 relies on that), so the container, a prompt-injected `claude -p` run, or an untrusted cloned repo's lifecycle hook can run the flip loop, and in the GHCR DooD image the manager is root with `DATA_DIR` at an identical host path. I am keeping MEDIUM rather than raising it, because the exploit is constrained in ways the write-up overstates: `wx` will not overwrite an existing target (it falls through to `name-1`, `name-2`…), and in the operator-upload case the attacker picks only the destination directory — the file name and bytes are the uploader's, so `.zshenv` only lands if the operator uploads a file by that name. The unconstrained variant needs `workspace_upload_enabled` on (off by default) *and* no `BASIC_AUTH_PASSWORD`, where a container can POST its own name and bytes to `/api/instances/:id/upload` itself (the `x-codebay-request` header is a CSRF guard, not a secret) — that combination is a genuine container→host arbitrary-file-create escape.

## Recent committers (`git log`)

- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-28)
