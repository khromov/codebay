# NEXT_STEPS: deepsec security-fix rollout (handoff)

These are working notes for the next agent. They are untracked: don't commit them. Last updated 2026-12-22.

## Background

- A deepsec scan produced the findings in `findings/` (CRITICAL 2, HIGH 6, HIGH_BUG 3, MEDIUM 35, BUG 29; BUG was out of scope). The 46 in-scope findings were grouped by root cause into 14 clusters.
- One Opus 5.5 Codebay sandbox per cluster validated each finding and fixed the real ones. Each fix went through an independent reviewer subagent and became one PR. More PRs followed from the maintainer's decisions on the questions those agents raised.
- **Round 1 is merged and verified on macOS** (see below). **Round 2, the remaining open PRs, is waiting on review.**
- The maintainer's workflow: they review PRs one at a time and tell you which to merge. After each merge round they want **each merged fix verified on this Mac, one local agent per fix, run one after another**. Open questions the agents raise must be **put to the maintainer**, and their answers **relayed back to the sandbox agents**. Never decide those questions yourself.

## Current state

- **`origin/main`** is `99c9b04`. That is round 1 plus #268, a code-server install change that makes Docker-in-Docker's `docker-init.sh` run in sandboxes.
- **The local checkout** is still at `35c22e1`; run `git pull` first.
- **Merged in round 1**, squash-merged in this order: #262, #246, #259, #261, #249, #245, #255, #256, #260. CI is green on Ubuntu, macOS and Windows.

### Open PRs (round 2), in the suggested merge order

Mergeability was last checked on 2026-12-04, before #268 merged. Re-check it.

| # | PR | Status / notes |
|---|---|---|
| 1 | #247 Host allowlist when no password is set | It was clean. #247, #248 and #251 all edit `auth.server.ts`, so bring each one up to date with `main` just before merging it. |
| 2 | #248 Origin check on page form actions; `/api/browse` is GET-only | Clean. A dev server behind a proxy that rewrites `Host` now needs `PUBLIC_ORIGIN`. |
| 3 | #251 **Behaviour change:** refuses a non-loopback bind without a password (Docker image included; `CODEBAY_ALLOW_INSECURE_BIND=1` opts out), plus a Basic Auth lockout | Clean. |
| 4 | #250 Credentials: MCP token revoked on disable, scoped gh token lookup, DATA_DIR 0700, writeFileScript `umask 077` | **Conflicted** with #246. Merge it early: its `umask 077` also closes the OrbStack umask-0000 problem described below. |
| 5 | #257 **DRAFT:** gh tokens only for github.com, the clone host and an allowlist | After #250. |
| 6 | #264 Boot-log buffer capped by size (4 Mi chars per instance, 1 Mi per chunk) | **Conflicted**, small. |
| 7 | #254 Exec output truncated at 8 MiB (`ok:false` + `truncated:true`), capture limits | Clean. Also fixes an MCP `git_push` bug. |
| 8 | #265 Capture passes run one at a time per instance | **Stacked on #254.** Retarget it to `main` after #254 merges. |
| 9 | #253 Framing headers and `CODEBAY_FRAME_ANCESTORS` opt-out; service-worker scope pinned to `/p/<id>/` | **Conflicted** with #262. Consider landing it together with #267. |
| 10 | #252 **Behaviour change:** `initializeCommand` skipped unless the Advanced setting is on; rebuild validates the config before touching the old container | **Conflicted.** |
| 11 | #266 Workspace writes confined (symlink/FIFO-safe); compose sidecars stopped before a rebuild | **Stacked on #252.** Retarget it after #252 merges. |
| 12 | #263 devcontainer CLI started with an allowlisted env, so `${localEnv:…}` can no longer leak manager secrets | **Conflicted.** Merge after #252, since both edit `devcontainer.server.ts`. |
| 13 | #258 CI hardening: release split into build and publish jobs, SHA-pinned actions, `.env` untracked | Clean. The release gate only works after the maintainer sets up the `npm-publish` environment: required reviewers, restricted to the `main` branch, and the environment name added to npm's trusted-publisher settings. |
| 14 | #267 **DRAFT:** per-instance origin for the editor (ticket and cookie auth, sandboxed iframe, postMessage) | It has a **known high-severity gap** (open question 17). Don't merge it until that's decided. |

- **Bringing a conflicted PR up to date:** have its sandbox agent merge `main` into the branch. Don't rebase, so there's no force-push and commits the maintainer has already reviewed stay intact.
- **Squash-only:** the repo allows only squash merges, and the **squash commit body is the PR body**. A line starting with `BREAKING CHANGE` in a PR body would make release-please cut 1.0.0. The maintainer decided none of these is breaking, so keep `fix:` titles with no `!`.

## macOS verification of round 1 (done 2026-12-04)

Every merged fix was verified on this Mac (macOS 27.2 arm64, Bun 1.4.5, OrbStack), one agent at a time:
- the fix's tests, plus red/green against the pre-fix commit in a temporary worktree;
- a live check against a scratch manager.

| PR | Result | Notes |
|---|---|---|
| #262, #246, #259, #249, #245, #256 | PASS | |
| #261 | PARTIAL | The fix works live. Its main test can't fail on macOS: BSD `pgrep -x` matches argv[0], and the fake is a shebang script. |
| #255 | PARTIAL | Log injection is fully fixed. Coalescing only merges signals that arrive during a reconcile, so 50 in-container curl signals still give 50 reconciles. |
| #260 | PARTIAL | The basename fixes work, including APFS case variants. **Uploads still escape the workspace on macOS**: about 5.5% per upload under a live swap race, first escape within 1–3 uploads. Uploads are off by default. |

**Ground rules for the next local verification round.** Embed these in each agent's prompt:
- **Checkout:** leave the main checkout untouched. Build the pre-fix comparison in a `git worktree` under scratch and remove it at the end.
- **Scratch manager:**
  - `DATA_DIR=<scratch>`, a port in the 7301–7309 range, `DISABLE_OPEN_BROWSER=1`.
  - Never use `~/.codebay` or port 6969.
  - Set dummy `CODEBAY_CLAUDE_CODE_TOKEN`/`CODEBAY_GITHUB_TOKEN`, and point `claude_config_dir` (in the scratch DB's `options` table) at a scratch folder, so real credentials never enter scratch containers.
  - For anything that renders UI, use `MODE=development`. The local `.mochi/` is stale; don't rebuild it.
- **Deleting an instance:** `POST /api/instances/:id/delete` with `x-codebay-request: 1` and `content-type: application/json` (not `DELETE`).
- **Docker hygiene:** only touch containers and images you created. Other containers (e.g. `espressif/idf`) come and go on this daemon. Never prune.
- **Browser:** headless Chrome with a throwaway `--user-data-dir`. Spy on clipboard APIs; never touch the real clipboard.

**Environment quirks found:**
- **bash:** a bare `bash` on this Mac resolves to Homebrew bash 5.3. `/bin/bash` is 3.2. Test generated scripts under both, using a PATH shim.
- **OrbStack `docker exec` runs with umask 0000**, so container files Codebay creates start out world-writable. `~/.claude` ends up 0777, and agent-run files are 0666 in a 0777 dir.
- **`host.docker.internal`** doesn't resolve on the macOS host itself.
- **`mcr.microsoft.com/devcontainers/base:ubuntu`** is now Ubuntu 26.04 with **Rust coreutils (uutils)**. A renamed copy or symlink of `sleep` refuses to run. The ttyd script works on it.

## Open questions (none decided yet; ask the maintainer, then relay)

### From round-1 PRs
1. **Host-side git runs repo hooks.** The legacy-config migration in #252 runs `git checkout` on the host in a workspace the container can write, so a `post-checkout` hook, `core.fsmonitor` and similar would run on the host. Other host git calls may share this. Give it its own sandbox? A likely fix is `-c core.hooksPath=/dev/null -c core.fsmonitor=false` on every host git call.
2. **#262 follow-up:** base the basicAuth exemptions on the matched route pattern rather than the normalised path, so future wildcard routes stay safe. Separately, the request-log filter hides probes to `/api/bridge` and `/mcp`.
3. **#256:** accept the 2 s OSC 52 gate as a partial mitigation, or add a toast with a preview for every container clipboard write?
4. **#259:** re-apply 0600 on start for existing containers? Also, `codebay.devcontainer.json`, which holds the custom env var values, is 0644.
5. **#261:** log a message when port 7681 is already taken in the container (today it skips silently)?
6. **#261's test on macOS:** make it meaningful there. Start the fake as a symlink named `ttyd` pointing at `process.execPath`, and assert that `pgrep -x ttyd` sees it before running the launcher. Don't symlink `sleep`, since uutils refuses that.
7. **#260 on Windows:** the upload race stays open on Windows; defer it? macOS is item 24.
8. **#258:** `publish-docker.yml` never fires on release tags, because tags release-please creates with `GITHUB_TOKEN` don't trigger workflows. GHCR therefore has no `:latest` or version tags. Fix it?

### From open PRs
9. **#257:** should a local-folder sandbox whose remote is a GitHub Enterprise server get that host's token? Today only the allowlist gives it, and the allowlist applies to every sandbox.
10. **#264:** are these limits right? Should `devcontainerUp`'s `stdoutText` and the browser-side log buffer also be capped?
11. **#263:** accept the allowlist and what it withholds? That is `GITHUB_TOKEN`/`DEVCONTAINERS_OCI_AUTH` for private features, static AWS keys, and any arbitrary `${localEnv}`. The opt-in is Settings → Host environment variables.
12. **New bug:** compose-based configs never get code-server's port published, because the spec ignores `appPort` for compose.
13. **#266:** local-folder projects whose devcontainer config is a symlink now fail to boot, because the copy turns relative links into absolute ones. Keep relative links as they are, or follow config links?
14. **#266:** should a sidecar that won't stop fail the rebuild? #252 only warns when the old container can't be removed.
15. **#266:** sidecars that don't mount the workspace are restarted on every rebuild. Is that acceptable?
16. **#266:** pass `--mount-workspace-git-root false` to the CLI? Otherwise an outer git repo gets mounted, and a container can redirect that via `.git/config`.
17. **#267 (HIGH):** in port mode, cookies go to every port on the host, so a container can capture a sibling instance's cookie and replay it, via `host.docker.internal` or when `HOST=0.0.0.0`. Options:
    - an unguessable per-instance hostname such as `<random>.codebay.localhost` (the agent's preference);
    - a token in the path instead of a cookie;
    - documenting port mode as for trusted repos only.
18. **#267:** land it together with #253?
19. **#267:** show a one-time "rebuild to finish securing" notice for existing instances?

### From the macOS verification
20. **OrbStack umask 0000:** #250's `umask 077` fixes the writeFileScript writes. Agent-run files (`exit`, `pgid`, `stream.jsonl`, `stderr.log`) and the run dir also need it.
21. **Agent runs ignore SIGINT.** `run.sh` is launched with `&` from a non-interactive `bash -lc`, so SIGINT is ignored for the whole run (`SigIgn` shows it). `run.sh`'s INT trap never fires and stop_run's SIGINT does nothing; stopping relies on the TERM sent 5 s later. Real Node `claude` might still install its own handler; that's unverified.
22. **#255:** add a minimum interval between reconciles (run the first immediately, then at most one per 250 ms), so that signals spaced a few ms apart also coalesce. A repro is in `scratchpad/verify/255/repro/paced.ts`, which may be gone; rebuild it from this description if needed.
23. **Mochi (framework):** the CSRF warning logs the raw `Origin` header. Bun rejects ESC and CR, but bytes 0x80–0xFF (C1 controls) get through. Report it upstream or sanitise?
24. **#260 on macOS (most important):** uploads still escape on macOS. The fix the macOS agent proposed is to open with `O_NOFOLLOW_ANY` (`0x20000000`, hardcoded because `fs.constants` lacks it) on a realpath'd base, for both the inbox file create and the `.gitignore` create. It needs no FFI: Bun passes raw flags to `open(2)`. A probe saw 0 escapes in 50k attempts. The abort-path `unlink` also follows a swap. `openat` via `bun:ffi` was judged fragile: the variadic `mode` arrives garbled on darwin-arm64. Should a sandbox make this fix?
25. **Tests that can't fail on macOS:** #260's `pinnable` tests are skipped there and #261's main test is vacuous there, so macOS CI won't catch regressions. Add macOS-meaningful variants?

## Decisions already made (don't re-ask)

- Findings are clustered by root cause, one PR per cluster.
- **Proxy path bypass:** a neutral-worded PR (#262, merged).
- **#247:** the Host check applies only when no password is set.
- **#248:** the Origin check is enough; no typed confirmation for shutdown or rebuild-all.
- **#246:** keep following symlinks in `output-styles`.
- **#245:** a stalled backlog ends as `error`.
- **#249:** latest release plus upstream `SHA256SUMS`, not a pinned version.
- **#250:** keep it as is. Token narrowing is the separate draft #257.
- **Separate PRs approved:** `~/.claude.json` permissions (#259) and the ttyd launcher check (#261).
- **#251 and #252:** not breaking (`fix:`, no `!`). Keep the `dev` script's explicit insecure-bind opt-out. The trusted-proxy client-IP setting is deferred.
- **#252:** `initializeCommand` behind an opt-in setting, off by default; validate the config before removing the old container.
- **Trust model:** do #263 (CLI env allowlist) and #266 (symlinks plus sidecars). **Don't** refuse privileged mode or host mounts, and **don't** move the merged config out of the workspace yet (both deferred).
- **#253:** add `CODEBAY_FRAME_ANCESTORS`. The per-instance-origin redesign is the draft #267.
- **#254:** truncate rather than fail. Capture serialisation is a separate stacked PR (#265), and the boot-log byte cap is #264. A per-file capture cap and a default exec timeout are deferred.
- **#255:** no bridge rate limit and no chime debounce. Question 22 is new evidence, though.
- **Release:** the maintainer merges; agents never merge on their own.

## Driving the Codebay sandboxes

- **Server:** `http://192.168.10.139:6969/mcp`. The bearer token is in the user-scope `codebay` entry of `~/.claude.json`. The project `.mcp.json` points the MCP client at localhost, so the client fails with ECONNREFUSED. Drive the server with curl over JSON-RPC instead:
  1. `initialize`, keeping the `mcp-session-id` it returns;
  2. send `notifications/initialized`;
  3. then make `tools/call` requests.
  - As of 2026-12-22 the server wasn't reachable from this Mac; check whether it's up.
- **`run_agent` / `create_sandbox` default to a 30-minute run limit.** Pass `timeout_minutes: 180`: several runs hit 29–30 minutes, and two were killed by the limit.
- **Use `model: "claude-opus-5-5"`** (the maintainer asked for Opus 5.5). Leave `effort` unset.
- **No more than 10 sandboxes at once** on the server. Stop a sandbox when its run finishes.
- **Follow-ups go to the sandbox agent that owns the PR.** Don't investigate on the host yourself.
  - For code changes, resume its session (`resume_session_id`; get the current `session_id` from `get_run`). Resuming a long session costs about $5–18.
  - For PR-description-only edits, start a fresh run in the same sandbox, which costs about $0.30.
- **Sandbox prompts:** use `source: https://github.com/khromov/codebay.git`, `branch: main`, and inline the finding texts. The prompt must say to follow AGENTS.md, reproduce first, run `bun run checks`, dispatch a reviewer subagent with the diff but not its conclusions, and keep PR text free of exploit payloads (the repo is public).

| PR(s) | Sandbox id | Latest run id |
|---|---|---|
| #252 | de27673f-4186-41bd-afdf-50e701854120 | a3f6b4380325465c |
| #247 | c61e268d-6d7e-4632-9150-4f17551dab59 | 1142b18882fa4ed4 |
| #251 | 53fe5b89-0426-4c20-ae33-bb135eb95ee3 | e372a35e212d4928 |
| #248 | c7ef77d6-77bf-4522-a586-be299e1fc70a | 09d91473e767435a |
| #253 | 46da189d-4892-4f91-b0dc-0f3094df208c | 916514480c1b4792 |
| #254, #265 | 335a8266-c36f-43b6-afeb-9cf78174bd60 | 10ada6dae3e54d11 |
| #250, #257 | 69ffe5eb-e2ee-4121-8ac1-aa2c49d68d8d | 2c96ea1a4c034166 |
| #258 | 8f3191ca-c1d0-42d2-8cf8-92df5f8e3051 | 676680dd6d974483 |
| #263 | 3969b979-10f3-4225-9977-2f68ae327aad | 93a6408d0a104b0e |
| #264 | 1be58bb0-c3d0-422e-8d1e-8068f76f9534 | 8cbae218559c418e |
| #266 | fb953377-d94f-4ee7-b0a6-ac9a3dabd3d1 | 53e93740ad6d4117 |
| #267 | 980f67fd-cfb0-4a6d-bdf9-17dc7547a62c | 6e827e2978474226 |

**Sandbox caveats:**
- Sandboxes for merged PRs can be deleted.
- The #251 and #248 rows are fresh-session runs (description edits only). For code changes there, resume the original sessions, which `list_runs` shows.
- Sandboxes created before #268 merged may still need `sudo /usr/local/share/docker-init.sh true` before Docker-in-Docker works inside them.

## Suggested next actions

1. `git pull`. Put the open questions to the maintainer in batches, starting with 24 (macOS upload escape) and 17 (#267 cookie gap). Relay the answers to the owning sandbox agents.
2. Ask the maintainer whether to bring the conflicted PRs up to date now (#250, #252, #253, #263, #264, plus #265/#266 once their bases merge) or just before each review.
3. As the maintainer merges round 2, run the per-fix macOS verification again, one local agent per merged fix, one at a time, with the ground rules above.
