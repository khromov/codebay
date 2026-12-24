# [MEDIUM] Mutable action tags and floating npm version in the job that holds npm publishing rights

**File:** [`.github/workflows/release.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/release.yml#L38-L98) (lines 38, 52, 56, 79, 83, 94, 98)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-supply-chain`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

Every action is referenced by a mutable major tag rather than an immutable commit SHA: `googleapis/release-please-action@v5` (L38), `oven-sh/setup-bun@v2` (L56, L83), `actions/checkout@v6` (L52, L79), `actions/setup-node@v6` (L94). L98 additionally installs `npm@latest` — an unpinned package resolved at run time — into the job that then performs the publish. A tag is a movable ref: whoever controls (or compromises) the upstream repository can repoint `v5`/`v2`/`v6` at new code, which then runs in a job holding `contents: write`, `pull-requests: write`, and an npm-publish-capable OIDC identity. This is the tj-actions/changed-files class of incident, and here the payoff is a provenance-signed malicious release of a package whose documented purpose is executing code with the operator's credentials.

## Recommendation

Pin every `uses:` to a full 40-character commit SHA with a trailing `# vX.Y.Z` comment, and let Dependabot (`package-ecosystem: github-actions`) propose bumps. Pin npm to an exact version (`npm install -g npm@11.5.1`) instead of `@latest`. Consider restricting allowed actions repo-wide via Settings → Actions → General.

## Revalidation

**Verdict:** true-positive

Verified reference by reference: `googleapis/release-please-action@v5` (L38), `actions/checkout@v6` (L52 and L79), `oven-sh/setup-bun@v2` (L56 and L83), `actions/setup-node@v6` (L94), and `npm install -g npm@latest` (L98). I confirmed the workflow-scope `permissions` block at L21-24 with no per-job override, so this job does hold contents:write, pull-requests:write and an npm-publish-capable OIDC identity, matching the finding's framing. Not a duplicate of F2 despite the identical class: the explicit rule is that `duplicate` is valid only within a single file, and F2 is in publish-docker.yml while this is release.yml. Also not a duplicate of F4 within this file — F4 is about permission scoping and the ordering of untrusted code against the publish credential, this is about dependency pinning; different root causes and disjoint remediations. The sharpest item here is the one specific to this workflow: `npm@latest` is resolved at run time and installed globally into the job that then publishes, and the comment at L92-93 already pins down the exact floor (>= 11.5.1 for trusted publishing), so an exact version costs nothing and removes a fully unpinned runtime fetch from the publishing job. On likelihood, `oven-sh/setup-bun@v2` is the most plausible upstream-compromise vector of the set — a smaller publisher than GitHub, Google or Docker — which makes this marginally more concerning than F2's all-first-party list. As with F2, exploitation requires upstream compromise rather than an attack on this repo, and `.github/dependabot.yml` does not exist so the tracking recommendation is apt. MEDIUM is appropriate for a least-privilege/pinning gap in the release path; severity unchanged.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
