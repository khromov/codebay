# [HIGH_BUG] Failed or intercepted ttyd download leaves a permanently broken executable on PATH that is reported as a successful install

**File:** [`src/container-injections/ttyd.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/ttyd.ts#L10-L19) (lines 10, 16, 19)
**Project:** devcontainers-manager
**Severity:** HIGH_BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The static-binary fallback writes directly to a PATH location and then verifies only that *a file exists there*:

  L16 `curl -fsSL "$url" -o /usr/local/bin/ttyd;`
  L17 `wget -qO /usr/local/bin/ttyd "$url";`
  L19 `chmod +x /usr/local/bin/ttyd; command -v ttyd >/dev/null 2>&1`

There is no `set -e`, and only the 'no curl/wget' branch exits non-zero — so a curl/wget failure falls through to the unconditional `chmod +x`, and `command -v ttyd` then succeeds on whatever bytes landed. Three realistic inputs produce a non-functional file: a transfer cut mid-download (truncated binary — exactly the egress-firewalled scenario this install path exists for, per devcontainer.server.ts L80 'build time is the only reliable moment to fetch in an egress-firewalled container'); an HTTP error, where `curl -f -o` still leaves the created/truncated output file behind (the reason `--remove-on-error` exists), as does `wget -O`; and a captive portal or intercepting proxy returning 200 with HTML, which `-f` does not catch at all and no checksum exists to catch either.

The result is reported as success at every layer: `apply()` logs '✓ ttyd installed' (L41), and `check()` runs the identical `command -v ttyd` CHECK_SCRIPT (L21, L47) so the health row shows ttyd present. The terminal is nevertheless dead — `TTYD_LAUNCH` (devcontainer.server.ts L369-374) passes `command -v ttyd`, then `nohup ttyd … &` execs the junk file and dies with 'Exec format error' into /tmp/ttyd.log; `relaunchSurface` backgrounds that and gets exit 0, so `res.ok` is true and no warning is logged on the host (instances.server.ts L889). The operator sees 'ttyd ✓' next to an unreachable terminal.

Worst of all it never self-heals: L10 `if command -v ttyd >/dev/null 2>&1; then exit 0; fi` short-circuits every subsequent boot, restart and rebuild retry, and because the same INSTALL_SCRIPT is wrapped as the build-time `codebay-ttyd` feature (devcontainer.server.ts L81-86, which swallows failure by design) the poisoned file is committed into the cached image layer and inherited by every container built from it. Nothing anywhere else removes or re-verifies /usr/local/bin/ttyd. The sibling installer already avoids all of this: claude-code-install.ts downloads to `mktemp` and judges success by `claude --version`, with the comment 'Success is judged by `claude --version` … not `command -v claude`, so a stranded binary the wrapper still resolves falls through'.

## Recommendation

Download to a temp file, verify it, and only then install it atomically — e.g. `f=$(mktemp); curl -fsSL --remove-on-error "$url" -o "$f" || exit 1; chmod +x "$f"; "$f" --version >/dev/null 2>&1 || { rm -f "$f"; exit 1; }; mv "$f" /usr/local/bin/ttyd` (and `wget -O "$f" … || { rm -f "$f"; exit 1; }` on the wget branch). Change CHECK_SCRIPT and the install's final verification from `command -v ttyd` to `ttyd --version >/dev/null 2>&1` so a non-functional binary fails loudly instead of showing a green health row, and make the L10 short-circuit use the same version probe so a poisoned install is repaired on the next boot rather than cached forever.

## Revalidation

**Verdict:** true-positive

Confirmed line by line. ttyd.ts INSTALL_SCRIPT has no `set -e`; only the 'no curl/wget' arm exits non-zero (L18), so a failed `curl -fsSL "$url" -o /usr/local/bin/ttyd` (L16) or `wget -qO /usr/local/bin/ttyd` (L17) falls straight through to the unconditional `chmod +x /usr/local/bin/ttyd`, and the script's exit status is then just `command -v ttyd` (L19) — which passes on whatever bytes landed. /usr/local/bin is on root's default PATH both at runtime and in the build-time feature, so that probe does succeed. At least three paths leave bytes behind: (a) GNU wget opens `-O` eagerly in main() before the request, so the file is created/truncated regardless of outcome — on a wget-only image any failure deterministically yields an empty executable; (b) a transfer cut mid-download leaves a truncated binary, which is exactly what `--remove-on-error` exists for ('prevents curl from leaving a partial file in the case of an error during transfer', per the local curl 8.7.1 man page I checked); (c) an intercepting proxy or captive portal answering 200 with HTML is not caught by `-f` at all and there is no checksum. I am less sure about the writeup's HTTP-error sub-case for curl specifically — with `--fail` libcurl aborts in the header phase, so the tool's lazy `tool_create_output_file` may never fire and no file would be created (in which case `chmod` fails, `command -v` fails, and the failure *is* reported correctly) — but that is one sub-case out of several and does not weaken the finding. The reporting and persistence claims all verify: apply() logs '✓ ttyd installed' on install.ok (L41); CHECK_SCRIPT (L21) is the identical `command -v ttyd`, so health.server.ts's per-injection row shows ttyd present while `surfaceAccessible(host_port)` fails; TTYD_LAUNCH (devcontainer.server.ts L366-374) passes `command -v ttyd`, then backgrounds the junk file with `nohup … &`, so the `bash -c` returns 0 and instances.server.ts L889 logs no warning; and L10's `command -v ttyd && exit 0` short-circuits every later boot, restart and rebuild. Worse than the writeup says in one respect: TTYD_FEATURE_INSTALL (devcontainer.server.ts L81-86) wraps the same script in `( … ) || echo …; exit 0`, so a poisoned file is committed into a cached image layer that a rebuild will not even re-execute — the only escape is deleting the instance, which `rmi`s the images. The sibling claude-code-install.ts does this correctly (mktemp + `claude --version`), which shows the pattern was known. HIGH_BUG stands: when triggered it permanently bricks terminal mode's only surface while reporting green.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-09)
