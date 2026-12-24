# [BUG] read_file reports an unreadable file as empty content instead of an error

**File:** [`src/lib/sandbox-ops.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/sandbox-ops.server.ts#L125-L135) (lines 125, 126, 133, 134, 135)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`readWorkspaceFile`'s script branches only on `[ ! -f "$1" ]`. A file that exists but cannot be read (mode bits, a directory-permission denial on a parent, an I/O error) takes the success branch: it prints `CODE_MARKER0`, then the `OUT_MARKER`, then `base64 < "$1"` fails and writes its diagnostic to stderr — which this call does not surface, since only `res.error` from a non-zero exit is consulted and the script's last statement succeeds.

`decodeBlock` therefore finds an empty block and returns `''`, and the MCP `read_file` tool answers `{path, content: ""}`. An agent cannot distinguish "this file is empty" from "I was not allowed to read this file", which is exactly the case where it most needs to know — it will typically proceed to overwrite the file with content synthesised from an assumed-empty starting point.

## Recommendation

Emit a third status from the script (as `container-files.server.ts`'s `readFileScript` already does with its A/O/E marker) so an exists-but-unreadable file raises an error rather than returning empty content.

## Revalidation

**Verdict:** true-positive

Traced the script's shell semantics precisely. `readWorkspaceFile` (122-136) branches only on `[ ! -f "$1" ]`, which needs stat on the file and execute on its parents — not read on the file itself. For an exists-but-unreadable regular file the success branch runs: `CODE_MARKER0` and `OUT_MARKER` print, then `base64 < "$1"` fails at redirection. In a non-interactive bash with no `set -e`, a redirection failure on an *external* command skips that command with status 1 and the shell continues; the final `printf '\n<END>\n'` succeeds, so the exec's ExitCode is 0 and `execInContainer` returns `ok: true`. The guard at line 134 looks for `CODE_MARKER1`, which was never printed, so nothing throws. `decodeBlock` then finds `"\n\n"` between the markers, `.replace(/\s+/g,'')` empties it, and `''` is returned — so `read_file` answers `{path, content: ""}`, indistinguishable from a genuinely empty file. Note the diagnostic bash writes is discarded too: stderr is only consulted via `res.error`, which is populated solely on a non-zero exit. The finding's recommendation is exactly right and the pattern already exists in-repo: `readFileScript` in container-files.server.ts:26-34 emits an explicit A/O/E status and `parseReadScriptOutput` surfaces `'<name> exists but is unreadable'` as an error. Reachability: container execs run as `remote_user` or root, so root-owned mode-600 workspace files, most of `/proc` and `/sys`, and `/etc/shadow` under a non-root remote user all hit this. BUG severity is correct — it is a correctness defect in an agent-facing API, not a boundary crossing, and the described consequence (an agent overwriting a file it assumed empty) is plausible. No test asserts the current behaviour, so nothing suggests it is intentional.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
