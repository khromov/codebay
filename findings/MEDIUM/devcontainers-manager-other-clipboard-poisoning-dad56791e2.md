# [MEDIUM] Container output writes the host clipboard with no user gesture, and clipboard-read is delegated to the framed editor

**File:** [`src/pages/App.svelte`](https://github.com/khromov/codebay/blob/deepsec/src/pages/App.svelte#L23) (lines 23)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-clipboard-poisoning`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Two clipboard paths cross the container boundary from the surfaces App.svelte mounts.

(1) OSC 52 writes: `src/components/TerminalPane.svelte:204-208` registers an xterm OSC-52 handler that calls `toClipboard()` for any sequence the container emits, which calls `navigator.clipboard.writeText()` (`:126-129`) with no length cap, no rate limit, and no requirement that the user initiated a copy; on failure it falls back to injecting a textarea into `document.body` and running `execCommand('copy')` (`:134-146`). In terminal mode there is no iframe at all — xterm renders directly into the manager's top-level document (`TerminalPane.svelte:263`), so there is no frame boundary and no Permissions-Policy gate. In Chromium, clipboard *write* for a focused same-origin document needs no prompt, so any process in the sandbox can silently replace what the operator is about to paste (the classic `curl … | sh` swap, or a swapped `git remote`/token) whenever that terminal tab has focus. Credit where due: the dangerous *read* request (`OSC 52 ; ?`) is explicitly refused in `src/lib/osc52.ts:10-11`.

(2) Delegated clipboard-read: the IDE iframe is created with `allow="clipboard-read; clipboard-write"` (`AppShell.svelte:496`), although the comment above it (`:490-491`) justifies only the write direction. Because the framed document is same-origin with the manager (see the trust-boundary finding), a container-controlled page in that frame can prompt for and then read the host clipboard, and the prompt is attributed to the operator's own localhost app — likely to be accepted. Host clipboard contents commonly include passwords and API tokens.

## Recommendation

Gate OSC 52 writes behind an explicit setting or a recent user gesture (and cap the payload size), mirroring how the read direction is already refused; surface a toast when a container writes the clipboard so a silent swap is visible. Narrow the iframe's Permissions-Policy delegation to `allow="clipboard-write"` unless terminal paste is measured to require read.

## Revalidation

**Verdict:** true-positive

Part 1 is confirmed and is what carries the finding. TerminalPane.svelte:204-208 registers `term.parser.registerOscHandler(52, ...)` which feeds any container-emitted sequence through decodeOsc52 into toClipboard, and :126-129 calls navigator.clipboard.writeText with no size cap, no rate limit and no gesture requirement; the execCommand('copy') textarea fallback at :134-146 is exactly as described. In terminal mode xterm renders into the top-level document (AppShell.svelte:484 mounts TerminalSplit, not an iframe), so there is no frame boundary or Permissions-Policy gate at all. In Chromium `clipboard-write` is auto-granted to the focused document of the active tab, and OSC 52 output typically arrives moments after a keystroke, so even browsers that insist on transient activation would usually permit it — silent host-clipboard replacement is real. Credit is correctly given for osc52.ts:10-11 refusing the `?` read request. Part 2, however, rests on a false premise: `clipboard-read` and `clipboard-write` have a Permissions-Policy default allowlist of `self`, so a same-origin iframe inherits both whether or not `allow=` is present — narrowing that attribute would not stop a container-controlled page in the frame from reading the clipboard. The real enabler there is same-origin (F1), not the delegation. One scoping note the finding omits: per README, a plain-http LAN origin is not a secure context and the browser refuses clipboard access entirely, so this applies to the localhost/https usage that is the default. Because part 1 stands independently of F1 and of part 2, this is a true positive; I keep MEDIUM — it is a deliberate feature whose abuse is indirect (the operator must later paste), but swapping a command headed for a host shell is a meaningful container-to-host influence channel that the documented ingress inventory (bridge + upload inbox) does not cover. Not a duplicate of F1: different vulnerability class, and the primary half involves no iframe.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-09)
