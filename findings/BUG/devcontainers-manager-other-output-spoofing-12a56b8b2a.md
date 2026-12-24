# [BUG] parseReadScriptOutput takes the first marker, so a container's login profile can spoof every file read

**File:** [`src/lib/container-files.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/container-files.server.ts#L40-L234) (lines 40, 234)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-output-spoofing`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`readFileScript` runs under `bash -lc`, so `/etc/profile`, `/etc/profile.d/*` and `~/.bash_profile` output precedes the script's own. `parseReadScriptOutput` resolves the marker with `stdout.indexOf(READ_MARKER)` — the *first* occurrence — so a container that prints `__CODEBAY_READ__O{"…":…}` from a profile script wins over the real file content. `exec.server.ts:43` solves exactly this problem with `lastIndexOf` and says so in its comment ("login-shell profile noise precedes every script's own output"), so the inconsistency here looks unintentional. A malicious repo's postCreateCommand can plant such a profile script.

Consequences: `editJsonFile` (line 234) is a read-modify-write, so a spoofed read makes the host write attacker-chosen JSON back over `~/.claude/settings.json` and `~/.claude.json` — including defeating the "never overwrite what we couldn't read" protection the function's own docblock promises. Every injection `check()` built on `readContainerFile` can also be made to report healthy. The same first-marker pattern in `log-capture.server.ts` has host-filesystem consequences (reported separately).

## Recommendation

Use `lastIndexOf` for the read marker (matching `afterMarker`), or better, emit a per-exec random nonce in the marker so profile output cannot forge it.

## Revalidation

**Verdict:** true-positive

The mechanism is real and I confirmed the inconsistency: `parseReadScriptOutput` resolves the marker with `stdout.indexOf(READ_MARKER)` (container-files.server.ts:40) while `afterMarker` uses `lastIndexOf` (exec.server.ts:43-45) with a comment explaining exactly why, and `checkPresence` likewise takes only the last line. Since `execInContainer` always runs `bash -lc`, profile output genuinely precedes the script's own, so a container that prints the marker from `/etc/profile.d/*` wins — and the docstring on line 38 ('so profile noise can't masquerade as file content') is therefore wrong. Where the finding overstates is impact, and that is why I'm downgrading it from MEDIUM security to BUG. I enumerated every consumer of the read path (`readContainerFile`, `readContainerFileResult`, `readJsonFile`, `editJsonFile`): they are claude-trust, code-server-dark, `readClaudeSettings` (used by attention-hooks, claude-effort-level, claude-model, claude-no-coauthor, claude-output-style, claude-statusline, claude-trust) and the `editJsonFile` read-modify-writes. Every one either writes the result straight back into the *same* container or returns a boolean for the health UI; none feeds a host path, a host filesystem write, or a credential decision — I checked claude-code-credentials specifically and it writes credentials unconditionally, so a spoofed 'absent' read cannot induce a host-side injection. The spoofer is the container, which already owns the `~/.claude/settings.json` / `~/.claude.json` it would make us clobber (and in fact has to own the file to make the concatenated `prefix + marker + realContent` parse as valid JSON at all, since `indexOf` keeps the real content in the payload). So no trust boundary is crossed: it is a correctness/robustness defect with a false docstring, worth the one-character fix (or a per-exec nonce), not a MEDIUM vulnerability.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
