# [MEDIUM] Unpinned, integrity-unverified binary downloaded and executed as root in a credential-bearing container

**File:** [`src/container-injections/ttyd.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/ttyd.ts#L15-L19) (lines 15, 19)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-unverified-binary-download`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The fallback fetches `https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.$t` (L15) and installs it to /usr/local/bin with `chmod +x` (L16-19), with no version pin and no checksum or signature verification. Two distinct weaknesses:

1. **Unpinned**: `releases/latest` means the artifact identity is whatever upstream published most recently. The code has no idea what it is about to run, so a compromised upstream release (or account) silently reaches every terminal-mode sandbox on the next boot, and builds are not reproducible.
2. **Unverified**: nothing validates the bytes. Transport is HTTPS with default cert verification and no `-k`, which is good, but it is the *only* control — any content substitution that survives the TLS boundary (a corporate TLS-terminating proxy, a captive portal, a mirror, the truncation case in the previous finding) is installed and executed unchallenged.

Blast radius is larger than a generic install script: `apply()` deliberately runs this with no `remoteUser`, i.e. as **root** inside the container (L34-38), the binary becomes the process that serves the interactive terminal the operator types into (so it sees every keystroke, including anything pasted), and by that point the container holds the operator's injected GitHub token and Claude Code credentials (github-credentials / claude-code-credentials injections) plus the workspace clone with push access. The same script is also executed at image-build time as the `codebay-ttyd` feature, where the fetched binary is baked into a layer that later rebuilds reuse. The container is the documented trust boundary, but these are the *operator's* host-derived credentials sitting inside it.

## Recommendation

Pin an explicit ttyd version instead of `latest` and verify the artifact before `chmod +x`: ship the expected per-arch SHA-256 next to the pinned version and check it (`echo "$sum  $f" | sha256sum -c -`) — or verify upstream's published checksum file — aborting on mismatch so the package-manager path remains the only unverified-by-us route (there, distro signing does the job). Keep the download in a temp file until it passes, per the previous finding. Treat claude-code-install.ts's `curl https://claude.ai/install.sh | run` the same way if that vendor publishes checksums.

## Revalidation

**Verdict:** true-positive

Factually accurate and not pre-accepted anywhere in the project's known-false-positive list. L15 fetches `https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.$t` — `releases/latest` means the artifact identity is whatever upstream published most recently, so there is no pin and no reproducibility — and L16-19 write it straight to /usr/local/bin and `chmod +x` with no checksum or signature check. Transport is the only control, and it is sound (HTTPS, default verification, no `-k`), so the exposure is specifically to anything that survives the TLS boundary: a compromised upstream release or account, a corporate TLS-terminating proxy, or the truncation case in F2. I verified the blast-radius claims rather than taking them: apply() calls `execInContainer({ containerId: target.containerId }, …)` with no remoteUser, and exec.server.ts L89 resolves that to `User: 'root'`; the fetched binary becomes the ttyd daemon serving the interactive terminal the operator types into; and by the time it runs, the github-credentials and claude-code-credentials injections have planted the operator's `gh` token and ~/.claude credentials inside that container, with the workspace clone retaining push access. The same script also runs at image-build time as the `codebay-ttyd` feature, so the fetched bytes are baked into a reused layer. This is CWE-494 (download of code without integrity check) plus an unpinned dependency; the attack is concrete but has a precondition outside the application's control, which is why MEDIUM rather than higher is right. Deliberately NOT marked a duplicate of F2: they overlap on L19 but are different defects with different fixes — F2 is 'a failed transfer is reported as a successful install and cached forever' (availability/correctness), F3 is 'the bytes are never identified or verified even when the transfer succeeds' (supply-chain integrity). Fixing one does not fix the other. Note the same class applies to claude-code-install.ts L31's `curl https://claude.ai/install.sh`, as the writeup says.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-09)
