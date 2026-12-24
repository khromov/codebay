# [BUG] Unanchored type=match patterns let a prerelease tag claim :latest and the stable version tag

**File:** [`.github/workflows/publish-docker.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/publish-docker.yml#L55-L57) (lines 55, 56, 57)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** low  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The `:latest` tag is enabled by `startsWith(github.ref, 'refs/tags/codebay-v')` (L57), which is true for any `codebay-v*` tag including a prerelease such as `codebay-v1.0.0-rc.1`. The version patterns on L55-56 (`codebay-v(\d+\.\d+\.\d+)` and `codebay-v(\d+\.\d+)`) are unanchored, so that same RC tag matches and extracts `1.0.0` / `1.0`. The result is that a prerelease build would publish `:1.0.0`, `:1.0` and `:latest`, overwriting the stable tags that every `docker-compose.yml` consumer pulls (the compose file pins `ghcr.io/khromov/codebay:latest`). This is latent today — release-please-config.json declares only `release-type: node` with no `prerelease` setting, so no RC tags are currently cut — but it will bite the first time a prerelease or hand-cut tag is pushed, and the comment block at L7-10 shows this tag-matching logic has already silently misfired once before.

## Recommendation

Anchor the patterns and exclude prerelease suffixes, e.g. `type=match,pattern=^codebay-v(\d+\.\d+\.\d+)$,group=1`, and guard :latest with an explicit stable-tag test such as `enable=${{ startsWith(github.ref, 'refs/tags/codebay-v') && !contains(github.ref, '-') }}`.

## Revalidation

**Verdict:** true-positive

The logic is deterministic and I verified it line by line. L57 gates `:latest` on `startsWith(github.ref, 'refs/tags/codebay-v')`, which is true for `refs/tags/codebay-v1.0.0-rc.1`. L55 `type=match,pattern=codebay-v(\d+\.\d+\.\d+),group=1` and L56 `codebay-v(\d+\.\d+),group=1` carry no `^`/`$`, and docker/metadata-action applies the pattern as given, so that same RC tag matches the substring `codebay-v1.0.0` and emits group 1 = `1.0.0`, plus `1.0` from L56. The trigger glob `codebay-v*` at L14 admits the tag in the first place. So an RC would publish `:1.0.0`, `:1.0` and `:latest`, clobbering the stable tags that docker-compose.yml L3 pins for every consumer. The root cause is sharper than the finding states: `flavor: latest=false` (L52) plus a hand-rolled `type=raw` is a workaround for `type=semver` being unable to parse the `codebay-` prefix, and in discarding `type=semver`/`latest=auto` the author also discarded metadata-action's built-in prerelease handling, which `type=match` has no notion of. I confirmed it is latent exactly as described: release-please-config.json contains only `release-type: node` with no `prerelease` key, and all 25 existing tags are plain `codebay-vX.Y.Z` with no `-rc`/`-beta`/`-alpha` ever cut. The comment at L7-10 does document a prior silent misfire of this same tag-matching logic, which supports the finding's framing. A plausible near-term trigger also exists beyond prereleases: a hand-cut tag such as `codebay-v0.17.2-hotfix` would republish `:0.17.2`. This is a provable release-engineering correctness defect, not a security vulnerability, so the finding's own BUG severity is right and I am affirming it; the finding's "low" confidence is understated — the code path is certain, only the triggering tag is hypothetical.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-08)
