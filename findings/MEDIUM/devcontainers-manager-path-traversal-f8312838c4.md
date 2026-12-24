# [MEDIUM] Source path with a `..` basename makes workspace_path escape the per-instance directory

**File:** [`src/lib/instances.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/instances.server.ts#L670-L676) (lines 670, 676)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `path-traversal`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

createInstance derives `folderName` from `parsedRepo?.repo || basename(source)` (L670) and builds `workspace_path = join(INSTANCES_DIR, id, folderName)` (L676). `basename('/Users/k/project/..')` is `'..'`, and path.join normalises, so workspace_path collapses to INSTANCES_DIR itself. assertDir() accepts such a path (it stats a real directory). Consequences: copyWorkspace() writes the source tree directly into <DATA_DIR>/instances (over other instances' directories); devcontainerUp passes `--workspace-folder <DATA_DIR>/instances`, so the container gets a read-write bind mount of EVERY other sandbox's workspace copy and of every per-instance `claude/` transcript mirror — an isolation break between sandboxes and a route to tampering with history that claude-history later restores into a different container; writeOverrideConfig writes `.devcontainer/` plus staged feature install scripts into INSTANCES_DIR; builtImages() hashes the workspace path, so two such instances share image tags and deleting one removes the other's images; and deleteInstance's `rm(join(INSTANCES_DIR, id))` misses the data entirely, orphaning whatever was copied in. The same value can arrive from a Git URL, because repo-url.ts's SEGMENT regex accepts `..` as the repo segment. Reachable from `POST /api/instances` and MCP `create_sandbox`, neither of which constrains the string.

## Recommendation

Sanitise folderName before joining: reject or replace anything that basename() had to change, and explicitly refuse '.', '..' and names containing path separators (the same discipline safeUploadName uses). Then assert `resolve(workspace_path).startsWith(join(INSTANCES_DIR, id) + sep)` before the row is inserted.

## Revalidation

**Verdict:** true-positive

Confirmed, including the exact path semantics (I evaluated only Node's `path` library, not the target code): `basename('/Users/k/project/..')` === `'..'`, and `join('/data/instances','uuid-1','..')` === `'/data/instances'`. `createInstance` (L670, L676) derives `folderName` from `parsedRepo?.repo || basename(source)` with no sanitisation and joins it straight into `workspace_path`; `assertDir` (L378-386) stats the resolved real directory and happily accepts it. Downstream consequences all hold: `copyWorkspace` writes the source tree directly into `<DATA_DIR>/instances`, merging over other instances' directories; `devcontainerUp(row.workspace_path)` passes `--workspace-folder <INSTANCES_DIR>`, giving the container a read-write bind mount of every other sandbox's workspace copy and every per-instance `claude/` transcript mirror (which `claude-history` later restores into other containers — a tamper path); `writeOverrideConfig` litters `.devcontainer/`, the staged feature install scripts and `.vscode/tasks.json` into INSTANCES_DIR; `builtImages(row.workspace_path)` hashes the path, so two such rows collide on image tags; and `deleteInstance`'s `rm(join(INSTANCES_DIR, id))` misses the copied data entirely. The Git-URL variant is also real — `SEGMENT = /^[A-Za-z0-9._-]+$/` matches `'..'` — though `git clone` into a pre-existing non-empty INSTANCES_DIR will usually fail, so the local-folder variant is the solid one. One nuance to correct: when DATA_DIR sits under the resolved source (e.g. `~/project/..` with the default `~/.codebay`), `fs.cp` rejects with ERR_FS_CP_EINVAL because dest is a subdirectory of src; the attacker simply picks a source whose parent is not an ancestor of DATA_DIR (`/tmp/x/..`), which works. The escape is bounded to exactly one level, since `basename` can never return a separator. Requires an authenticated caller (who already has exec), so MEDIUM — not higher — is right, but the cross-sandbox isolation break and permanent DATA_DIR pollution justify keeping it at MEDIUM rather than BUG.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-14)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-10-12)
