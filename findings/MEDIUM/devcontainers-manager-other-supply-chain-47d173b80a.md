# [MEDIUM] Mutable action tags in the job holding packages: write on a public registry

**File:** [`.github/workflows/publish-docker.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/publish-docker.yml#L29-L95) (lines 29, 32, 35, 38, 46, 65, 95)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `other-supply-chain`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

All actions use movable major tags: `actions/checkout@v6` (L29), `docker/setup-qemu-action@v3` (L32), `docker/setup-buildx-action@v3` (L35), `docker/login-action@v3` (L38), `docker/metadata-action@v5` (L46), `docker/build-push-action@v6` (L65, L95). The job holds `packages: write` (L26) and logs into ghcr.io with the GITHUB_TOKEN (L37-42), then pushes `:latest`, `:<version>` and `:<major>.<minor>` tags to a public image that operators are told to run as root with /var/run/docker.sock mounted and `--network host`. Anyone able to repoint one of those upstream tags — or compromise the upstream repo — executes code in a job that can overwrite `:latest` for every downstream operator, and can additionally read the registry credential straight out of the Docker config that `docker/login-action` writes to disk.

## Recommendation

Pin each `uses:` to a full commit SHA with a `# vX.Y.Z` trailing comment and track updates with Dependabot's github-actions ecosystem. Consider adding image signing (cosign keyless, which the existing OIDC setup already supports) so downstream operators can verify provenance of :latest.

## Revalidation

**Verdict:** true-positive

All cited references are verified mutable major tags: `actions/checkout@v6` (L29), `docker/setup-qemu-action@v3` (L32), `docker/setup-buildx-action@v3` (L35), `docker/login-action@v3` (L38), `docker/metadata-action@v5` (L46), `docker/build-push-action@v6` (L65 and L95). The job scope is confirmed: `permissions: contents: read, packages: write` at L24-26 (correctly job-scoped here, unlike release.yml), with a GHCR login using GITHUB_TOKEN at L37-42, then a push of `:latest`/`:<version>`/`:<major>.<minor>` at L94-105. A git tag is a movable ref, so this is the recognized Pinned-Dependencies gap (OpenSSF Scorecard; GitHub's own hardening guide), with the tj-actions/changed-files compromise — CVE-2025-30066 — as the direct precedent for the exact failure mode. Blast radius is what earns MEDIUM rather than a nit: the artifact is a public image that README/compose tell operators to run as root with `/var/run/docker.sock` mounted and `--network host`, so overwriting `:latest` is effectively root on every downstream host. Adversarially, two things temper it. First, exploitation is not reachable by an attacker against this repository alone — it requires compromising or repointing an upstream action. Second, every action here is published by GitHub (`actions/*`) or Docker Inc. (`docker/*`), the most heavily scrutinized publishers, a materially lower-likelihood population than the small-maintainer action behind the tj-actions incident; so the finding's "high" confidence is well placed for the factual claim but optimistic about likelihood. One minor over-statement: the claim that malicious code could additionally read the registry credential from the Docker config login-action writes is technically true but adds nothing, since that credential is the job's own GITHUB_TOKEN which the same code already holds via the environment. The remediation is sound and `.github/dependabot.yml` does not exist, so the suggestion to add the github-actions ecosystem is apt. Severity unchanged.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-08)
