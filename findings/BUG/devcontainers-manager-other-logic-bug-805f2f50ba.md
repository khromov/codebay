# [BUG] pgrep self-match guard is defeated by the script's own final line, stalling every IDE boot 90 seconds

**File:** [`src/container-injections/claude-code-ide-extension.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-code-ide-extension.ts#L16-L18) (lines 16, 18)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The comment on L10-11 claims the bracketed `install-extensio[n]` keeps pgrep from matching this script's own `bash -lc` argv, so it only sees the launch line's real background install. The bracket does neutralise the pattern literal itself, but the very same argv ends with L18's `code-server --install-extension ${EXTENSION_ID}` -- the string `install-extension anthropic.claude-code`, unbracketed -- and that is exactly what the ERE `install-extensio[n] anthropic.claude-code` matches.

`execInContainer` runs the script as `bash -lc '<whole script text>'`, so the parent bash's /proc/<pid>/cmdline contains the entire script including L18. `pgrep -f` matches the pattern against that joined cmdline and excludes only the pgrep process itself, not the invoking shell. The guard therefore always finds a match, `|| break` never fires, and the `for _ in {1..90}; do ... sleep 1; done` loop burns its full 90 seconds.

I verified the counterpart it is waiting on: devcontainer.server.ts:295-298 backgrounds `( ls -d ... || code-server --install-extension anthropic.claude-code ) >/tmp/code-server-ext.log 2>&1 </dev/null &`. Two consequences: (1) when that background install succeeds in 10-30s, the injection still waits the full 90s instead of breaking early; (2) when it failed outright (no Open VSX egress), the injection waits 90s and then attempts a doomed install. The L13 fast path only helps when the extension is already on disk at injection time.

Because `boot()` flips the row to `running` only after the last injection, and `running` is what gates the IDE, the proxy and the health/log monitors, this adds a fixed ~90s to the `creating` window on every IDE-mode boot and rebuild where the extension is not pre-baked into the image. Stage-1 parallelism can mask it behind a slow apt/npm install, but on a warm image it is the critical path. On images lacking pgrep the opposite happens: the command fails, `|| break` fires immediately, and no wait occurs at all.

## Recommendation

Make the final command unmatchable by the pattern rather than relying on the pattern being bracketed -- e.g. build the extension id for L18 from a variable (`e='anthropic.claude-code'; ... code-server --install-extension "$e"`) so the literal two-token string never appears in the argv. Alternatively poll for the extension directory with a bounded `ls -d` loop and drop the pgrep dependency entirely, which also fixes the no-pgrep images.

## Revalidation

**Verdict:** true-positive

Verified mechanically. exec.server.ts L101-107 builds `Cmd: ['bash', '-lc', script, ...args]`, so the entire INSTALL_SCRIPT text is argv[2] of the container's bash and appears in its /proc/<pid>/cmdline; `pgrep -f` matches its pattern against that space-joined cmdline and excludes only its own PID, never the invoking shell. The bracket in `install-extensio[n]` does neutralise the pattern literal itself (the text after `install-extensio` there is `[`, which `[n]` cannot match), but L18's `code-server --install-extension anthropic.claude-code` is in the same argv and is matched exactly: `install-extensio` + `[n]`→`n` + space + `anthropic` + `.`→`.` + `claude-code`. So the guard always finds a match, `|| break` never fires, and the `for _ in {1..90}; do … sleep 1; done` loop (L15-16) burns its full ~90 seconds. The script is ~500 bytes, well inside any procps cmdline-read limit, and `bash -lc` does not rewrite its own argv. I confirmed the counterpart at devcontainer.server.ts L295-298 (`( ls -d … || code-server --install-extension anthropic.claude-code ) >/tmp/code-server-ext.log 2>&1 </dev/null &`), and the boot-path impact: injections.server.ts puts claudeCodeIdeExtension in stage 1, instances.server.ts L586-596 awaits each stage serially, and the row only flips to `running` at L609 after the last stage, the sentinel and relaunchSurface — so on a warm image where tmux and the other stage-1 injections return in seconds, this is the critical path and adds a fixed ~90s to the `creating` window on every IDE-mode boot and rebuild where the extension is not pre-baked (the usual case, since the extension is installed into the container filesystem by postStartCommand, not into the image, and a rebuild gets a fresh container). The L13 fast path only helps if the background install already finished, which is unlikely in the second or two between `devcontainer up` returning and the injection starting. The no-pgrep inverse (`|| break` fires immediately, no wait at all) is also correct. BUG is the right severity: it is a deterministic, self-resolving delay, not a functional break — the post-wait `ls -d` recheck at L17 still succeeds.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-10)
