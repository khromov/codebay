# [MEDIUM] workflow_dispatch publishes an arbitrary caller-supplied ref to npm with no protected environment

**File:** [`.github/workflows/release.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/release.yml#L8-L115) (lines 8, 13, 76, 81, 115)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-missing-release-gate`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The `workflow_dispatch` `tag` input (L9-13) is passed straight to `actions/checkout`'s `ref:` (L81) and that tree is then typechecked, built and published (L115). The `publish` job declares no `environment:`, so there are no required reviewers, no wait timer and no deployment-branch/tag restriction — contrast deploy-marketing.yml, which does gate on `environment: github-pages`. The `if:` at L76 uses `!cancelled()` and treats `workflow_dispatch` as sufficient on its own, so the release-please gate is skipped entirely on that path.

Consequence: any actor with plain repository *write* access (not just a maintainer or admin) can push a tag containing arbitrary code and then dispatch this workflow to publish it to npm as `codebay`, with provenance attached, bypassing the conventional-commit/release-PR review flow. `ref:` is a checkout parameter rather than a shell interpolation, so this is privilege/process escalation, not command injection.

## Recommendation

Add `environment: npm-publish` to the `publish` job and configure that environment with required reviewers plus a deployment tag rule limited to `codebay-v*`. Optionally validate the dispatch input against a strict pattern (e.g. refuse anything not matching `^codebay-v[0-9]+\.[0-9]+\.[0-9]+$`) and assert that the checked-out package.json version matches the tag before publishing.

## Revalidation

**Verdict:** true-positive

Confirmed end to end. The `tag` input (L9-13) is `type: string`, `required: true`, with no pattern validation, and flows unmodified into `actions/checkout`'s `ref:` at L81 via `${{ github.event_name == 'workflow_dispatch' && inputs.tag || needs.release-please.outputs.tag_name }}`; that tree is then typechecked, built, verified and published at L115. `grep -rn 'environment:'` across all workflows returns a single hit — deploy-marketing.yml L23 — so the finding's contrast is exact: the npm-publishing job has no required reviewers, no wait timer and no deployment branch/tag restriction, while the far lower-impact Pages deploy does. The gate-bypass claim also holds: `release-please` is restricted to `if: github.event_name == 'push'` (L28) so it is skipped on dispatch, and `publish`'s `if: !cancelled() && (github.event_name == 'workflow_dispatch' || ...)` (L76) overrides the normal skip-propagation from `needs`, so the dispatch path runs with the conventional-commit/release-PR review flow entirely bypassed. Triggering `workflow_dispatch` and pushing a ref both require repository write access, so this is escalation from write to npm-publish, not an anonymous attack — and the finding states that correctly rather than overselling it as command injection. The finding is in fact slightly conservative: `checkout`'s `ref` accepts any branch, tag or SHA, so no tag push is needed at all; an ordinary feature branch suffices, which is easier than a tag under typical branch protection. Practical weight depends on how many principals hold write access, which is not determinable from source and for a single-maintainer project would mean no human escalation. But the durable risk is genuine and is what justifies MEDIUM: because trusted publishing delegates registry trust to GitHub, a stolen write-scoped PAT or one compromised collaborator account reaches a provenance-signed npm release without ever touching npm credentials, and nothing in this workflow — no environment, no reviewer, no tag-pattern check, no tag-vs-package.json version assertion — stands in the way. Severity unchanged.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-07-29)
