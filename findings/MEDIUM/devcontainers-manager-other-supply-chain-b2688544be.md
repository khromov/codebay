# [MEDIUM] npm-publish OIDC identity and a write-scoped GITHUB_TOKEN are exposed to third-party build code in the publish job

**File:** [`.github/workflows/release.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/release.yml#L21-L115) (lines 21, 24, 79, 98, 109, 112, 115)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-supply-chain`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`permissions:` is declared at workflow scope (L21-24), so `contents: write`, `pull-requests: write` and `id-token: write` are granted to BOTH jobs — including `publish`, which needs only `contents: read` + `id-token: write`.

The `publish` job runs a sequence of third-party code paths *before* `npm publish`: `npm install -g npm@latest` (L98), `bun install --frozen-lockfile` (L100), `bun run typecheck`/`bun run test` (L102-103, executing svelte-check/tsc/eslint and the repo's own test files), `bun run build` (L109, executing `mochi-framework build` from npm), and `bun run verify:package` (L112, which packs the tarball and installs it into a throwaway project — scripts/verify-package.ts). Every one of those steps executes with the job's ambient ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN. Because this repo is configured as an npm trusted publisher, that OIDC token can be exchanged for a short-lived registry credential, so arbitrary code in any of those steps can publish a backdoored `codebay` version carrying valid provenance attestation — the exact signal consumers rely on. The same code also sees the GITHUB_TOKEN that `actions/checkout@v6` (L79) persists into .git/config by default, now carrying `contents: write` and `pull-requests: write`.

Mitigating nuance: package.json declares no `trustedDependencies`, so Bun will not run arbitrary dependency postinstall scripts during `bun install`. The exposure comes from the build/test/verify steps and from npm's own lifecycle scripts during verify:package, not from `bun install` itself.

## Recommendation

Move `permissions` from workflow scope to per-job scope: `release-please` gets `contents: write` + `pull-requests: write`; `publish` gets `contents: read` + `id-token: write`. Set `persist-credentials: false` on the publish job's checkout. Best of all, split publishing into a dedicated job that holds `id-token: write` and does nothing but `npm publish` a pre-built artifact uploaded by an unprivileged build/test job, so no third-party build code ever shares a process environment with the publishing credential.

## Revalidation

**Verdict:** true-positive

This is the strongest finding in the set and I confirmed the structural premise directly: `grep -n 'permissions:'` shows release.yml's block at column 0 on L21 (workflow scope) while publish-docker.yml's is indented at L24 (job scope), and neither release.yml job declares its own override. So `publish` holds contents:write + pull-requests:write + id-token:write though it only checks out a tag, installs, tests, builds and publishes — `contents: read` plus `id-token: write` would suffice. The ordering claim is verified: L98 `npm install -g npm@latest`, L100 `bun install --frozen-lockfile`, L102 typecheck, L103 test, L109 `bun run build` (`mochi-framework build` from npm), L112 `bun run verify:package` all precede L115 `npm publish`. The mechanism is real and is exactly why npm's trusted-publishing guidance mandates an isolated publish job: when a job carries `id-token: write`, the runner injects ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN into every step's environment, so arbitrary code in any of those steps can mint an OIDC token for the `npm:registry.npmjs.org` audience and publish a backdoored `codebay` carrying valid provenance — laundering the very signal consumers trust, for a package whose documented job is executing code with the operator's GitHub and Claude credentials and Docker socket. Two corrections that do not change the verdict: `verify:package` uses `bun add <tarball>` (scripts/verify-package.ts L54), not `npm install`, so the "npm lifecycle scripts during verify:package" detail is imprecise — though it does spawn and boot the packaged server, and L98's global npm install does run npm's own scripts; and the stated `trustedDependencies` mitigation is more conservative than reality, since package.json indeed omits the field but Bun ships a built-in default-allow list of popular packages whose postinstalls it runs regardless, making `bun install` a live vector too. The `persist-credentials` sub-claim I could not fully confirm for checkout v6 (the default was `true` through v4; I am unsure whether v6 flipped it), but it is secondary — the OIDC exposure stands alone. Keeping MEDIUM rather than raising it: impact is severe and the fix is free, but the trigger still requires a compromised toolchain dependency.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
