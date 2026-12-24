# [MEDIUM] Git-tracked .env is excluded from neither .gitignore nor .dockerignore, and is baked into the public GHCR image

**File:** [`.github/workflows/publish-docker.yml`](https://github.com/khromov/codebay/blob/deepsec/.github/workflows/publish-docker.yml#L29-L101) (lines 29, 66, 96, 101)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `secrets-exposure`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

This workflow builds with `context: .` (L66, L96) against a Dockerfile that does `COPY . .` in the builder stage and then `COPY --from=builder /app /app` into the runtime stage, and pushes the result to a public GHCR repository (L94-105). `.dockerignore` excludes node_modules, .git, .mochi, .codebay, .test-data, Dockerfile, .dockerignore, docker-compose.yml and *.log — but not `.env`, `.env.*` or `.npmrc`. `.gitignore` does not list `.env` either, and `.env` is in fact a tracked file (committed in 53a8092 "wip").

I verified the file is currently 0 bytes and that no version of it in history ever contained content, so **no secret is exposed today**. The hazard is structural and latent: docker-compose.yml interpolates `BASIC_AUTH_PASSWORD`, `CODEBAY_GITHUB_TOKEN` and `CODEBAY_CLAUDE_CODE_TOKEN`, and Docker Compose automatically loads `./.env` from the project directory for exactly that interpolation — so the conventional and near-inevitable place for an operator to put those values is a file that (a) is already tracked, meaning a routine `git commit -a` sends real credentials to a public repository with no `git add` and no .gitignore to stop it, and (b) is inside the build context, meaning `docker build`/`docker buildx` lands them in an image layer published to a public registry. A GitHub token and a Claude Code token are exactly the credentials this product injects into containers, so disclosure is high-impact.

## Recommendation

Add `.env`, `.env.*` (keeping `!.env.example`) and `.npmrc` to both `.dockerignore` and `.gitignore`; run `git rm --cached .env` and commit a documented `.env.example` with empty placeholders instead. Tighten the Dockerfile to copy only what it needs (src, public, migrations, package.json, bun.lock, svelte.config.js, patches) rather than `COPY . .`, and add a CI step (e.g. gitleaks or trufflehog) that fails the build if a credential-shaped string is present in the context.

## Revalidation

**Verdict:** true-positive

Every factual claim checks out. `git ls-files` confirms `.env` is tracked; `git rev-list --all -- .env` returns exactly one commit (53a8092 "wip") and `git cat-file -s` on its only blob returns 0, so the finding's own admission that no secret was ever committed is accurate. Neither `.gitignore` (5 lines: node_modules, .mochi, *.tsbuildinfo, .codebay, .test-data) nor `.dockerignore` (9 lines, none matching .env/.npmrc) excludes it, while Dockerfile L21 does `COPY . .` into the builder and L35 `COPY --from=builder /app /app` into the runtime stage, and the workflow pushes that result to `ghcr.io/<owner>/codebay` — public, as evidenced by docker-compose.yml L3 pinning `:latest` for end users to pull. The compose file interpolates precisely `BASIC_AUTH_PASSWORD`, `CODEBAY_GITHUB_TOKEN` and `CODEBAY_CLAUDE_CODE_TOKEN` (L12-15), and `BASIC_AUTH_PASSWORD` uses `:?` so `docker compose up` hard-fails without it — which funnels the operator toward Compose's documented mechanism, `./.env`, the one file that is tracked and unignored. There is no `.env.example` to supply a safe template. Scope is correctly limited to the Docker image: package.json `files` does not list `.env`, so the npm tarball is unaffected. The reason this is not CRITICAL/HIGH is that there is zero exposure today — realizing it requires a future human writing live tokens into that tracked file and committing. I am nonetheless calling it a true positive rather than a hygiene nit, because the defect is demonstrably present in the repo right now, it inverts the protection every developer relies on (a tracked `.env` with no gitignore entry means `git commit -a` leaks silently), the impact if realized is disclosure of exactly the GitHub and Claude credentials this product injects into containers, and remediation is a two-line change. MEDIUM is the right composite of high impact and operator-dependent likelihood, so I am leaving severity unchanged.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-08)
