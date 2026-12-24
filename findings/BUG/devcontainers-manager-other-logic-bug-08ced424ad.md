# [BUG] extractScriptPath selects the interpreter binary instead of the statusline script, and the result is re-read on every page render

**File:** [`src/container-injections/claude-statusline.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-statusline.ts#L35-L87) (lines 35, 40, 55, 60, 87)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

extractScriptPath() splits the host's statusLine.command on whitespace and returns the FIRST token that is absolute (or ~/) and is an existing file. For the common configurations '/usr/bin/env node ~/.claude/sl.js', '/bin/bash ~/.claude/statusline.sh' or '/opt/homebrew/bin/bun ~/.claude/sl.ts', that first token is the interpreter, not the script. Consequences: (1) readStatusLineConfig() does readFile(interpreter, 'utf8') — decoding a binary lossily, which for /opt/homebrew/bin/bun (~90 MB) allocates a UTF-16 string of comparable size and then has Buffer.byteLength() walk it at 3 bytes per U+FFFD; (2) command.replaceAll(token, CONTAINER_SCRIPT_PATH) rewrites the interpreter path, so the container runs '${CLAUDE_CONFIG_DIR:-$HOME/.claude}/statusline.sh ~/.claude/sl.js' while the real script is never copied; (3) for a small interpreter the mangled bytes are written as statusline.sh mode 755 and executed by Claude Code, for a large one execInContainer refuses the payload and the whole statusLine merge is abandoned. The amplification is the serious part: readStatusLineConfig() is also the body of auth.status(), which preflight() (src/routes.ts:99-108) awaits in serverProps for the dashboard, /ide/:id and /settings — so every single page render re-reads that file from disk with no caching, and concurrent renders multiply it. The existing catch only covers an unreadable token ('A false-positive match must not disable the feature'), not a readable-but-wrong one.

## Recommendation

Prefer the LAST matching token, or require the candidate to look like a script (extension in .sh/.js/.ts/.py/.mjs, or a shebang in its first bytes) and reject anything whose mode has an execute bit but no shebang; cap the read with a stat() size check (e.g. the 90_000-byte ceiling claude-code-skills.ts uses) before readFile, and read as a Buffer rather than 'utf8' so binary content is detected instead of mangled. Separately, have auth.status() use a cheap presence probe (statusLine.type === 'command' && !!command) instead of running the full read on every page render.

## Revalidation

**Verdict:** true-positive

The core logic error is confirmed by reading the code. `extractScriptPath` (L35-42) does `command.split(/\s+/).find(t => (isAbsolute(t) || t.startsWith('~/')) && isExistingFile(expandTilde(t)))`, and Array.prototype.find returns the FIRST match — so for `/usr/bin/env node ~/.claude/sl.js`, `/bin/bash ~/.claude/statusline.sh` or `/opt/homebrew/bin/bun ~/.claude/sl.ts` the token returned is the interpreter, which is absolute and a real file (statSync follows symlinks, so a Homebrew shim passes too). All three downstream consequences follow: readStatusLineConfig L55 does `readFile(interpreter, 'utf8')` on a binary; L60's `replaceAll(token, CONTAINER_SCRIPT_PATH)` rewrites the interpreter path, so the container's command becomes `…/statusline.sh ~/.claude/sl.js` while the real script is never staged; and the mangled bytes go to writeContainerFile as statusline.sh mode 755. I checked the size interaction: EXEC_STDIN_MAX_BYTES is 130048, and on this host /usr/bin/env is 167712 bytes and /bin/bash 1961872, so after U+FFFD mangling (3 UTF-8 bytes per invalid byte) the write is refused and injectStatusLine returns early without calling mergeClaudeSettings — the statusLine feature is silently abandoned for this whole config class. The amplification is real too: claudeStatusline has an `auth` block whose status() is just readStatusLineConfig(), resolveInjections() includes it, and preflight() (routes.ts L99-120) awaits every auth.status() in serverProps for `/`, `/ide/:id` and `/settings` (L170, L182, L779) with no caching — so an uncapped readFile of an arbitrary host file sits on the SSR hot path, which for a ~90-130 MB `bun` interpreter means a multi-hundred-MB allocation per page load. The existing catch at L56-59 only covers an unreadable token, not a readable-but-wrong one, exactly as stated. Strong corroboration that this is unintended: injections.isolated.test.ts L1487-1490 tests precisely this shape but with a RELATIVE interpreter (`bash ${import.meta.path}`), which sidesteps the bug — no test uses an absolute interpreter. I am downgrading HIGH_BUG to BUG because the universally-triggered consequence is the loss of a cosmetic status line, the garbage-file-written sub-case needs an interpreter under ~43 KB (rare), and the severe memory/CPU amplification requires an absolute path to a large runtime binary; the input is the operator's own settings.json, so there is no attacker-reachable trigger.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
- Maria Verbenko <3428236+Visya@users.noreply.github.com> (2026-09-02)
