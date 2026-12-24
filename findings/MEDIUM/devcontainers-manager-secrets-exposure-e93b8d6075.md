# [MEDIUM] Whole build context (including the git-tracked, unignored .env) is baked into the shipped image, where Bun auto-loads it

**File:** [`Dockerfile`](https://github.com/khromov/codebay/blob/deepsec/Dockerfile#L21-L35) (lines 21, 35)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** high  •  **Slug:** `secrets-exposure`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

The builder stage does `COPY . .` (L21) and the runtime stage copies the result wholesale with `COPY --from=builder /app /app` (L35), so every file in the build context that .dockerignore does not exclude ends up in a published image layer. .dockerignore covers node_modules, .git, .mochi, .codebay, .test-data, Dockerfile, docker-compose.yml and *.log — but not `.env`, `.env.local`, or `.claude/`.

I verified that `.env` is currently tracked in git (`git ls-files --error-unmatch .env` matches) and is excluded by no .gitignore rule (`git check-ignore -v .env` reports no match; .gitignore lists only node_modules, .mochi, *.tsbuildinfo, .codebay, .test-data). Importantly, the file is 0 bytes in the working copy, in HEAD, and in commit 53a8092 that introduced it — so no secret is leaked today. This is rated MEDIUM as a latent channel rather than an active disclosure.

Why the channel is dangerous: docker-compose.yml sources BASIC_AUTH_PASSWORD (required, via `:?`), CODEBAY_GITHUB_TOKEN, CODEBAY_CLAUDE_CODE_TOKEN and MOCHI_KEY from the environment, and a `.env` file beside the compose file is Docker Compose's canonical place for exactly those values. The moment an operator or contributor fills in that tracked file, (a) the next `git commit -a` commits live credentials into a public repository, and (b) any locally built image embeds them at /app/.env. That file is not inert: Bun automatically loads `.env` from the project root, and this Dockerfile's `WORKDIR /app` plus `ENV NODE_ENV=production` (L47) additionally arm Bun's `.env.production` and `.env.production.local` auto-loading — so a baked file becomes live runtime configuration for CODEBAY_GITHUB_TOKEN, CODEBAY_CLAUDE_CODE_TOKEN, DATA_DIR and MODE. A baked `MODE=development` would also mount the /debug route (routes.ts:775). The same gap ships `.claude/` (including any settings.local.json) into locally built images.

## Recommendation

Add `.env*` and `.claude/` to .dockerignore, and add `.env*` (with a `!.env.example` exception) to .gitignore. Run `git rm --cached .env` and commit a `.env.example` with empty placeholder keys instead, so compose users have a template that is never tracked with values. Separately, stop copying the whole builder tree: have the runtime stage copy only what it needs (package.json, bun.lock, src, public, migrations, .mochi, node_modules) rather than all of /app, which keeps stray context files and devDependencies out of the shipped layers.

## Revalidation

**Verdict:** true-positive

I verified the mechanics end to end. The builder does `COPY . .` (L21) and the runtime stage copies the whole tree with `COPY --from=builder /app /app` (L35). .dockerignore contains only node_modules, .git, .mochi, .codebay, .test-data, Dockerfile, .dockerignore, docker-compose.yml and *.log — no `.env*`, no `.claude/`. `git ls-files` confirms `.env` is tracked and `git check-ignore -v .env` exits 1 (no rule matches; .gitignore lists only node_modules, .mochi, *.tsbuildinfo, .codebay, .test-data). I also confirmed the finding's honesty about current state: `git log -- .env` shows only commit 53a8092, and `git cat-file -s` on that blob returns 0 — the file is 0 bytes in the working copy and in every revision, so the published image carries an empty file and nothing is disclosed today. The liveness claim checks out against the Bun docs: Bun auto-loads `.env`, then `.env.production` (per NODE_ENV), then `.env.local`, then `.env.production.local`, and the Dockerfile sets both `WORKDIR /app` (L26) and `NODE_ENV=production` (L47), so a baked file at /app/.env becomes real runtime configuration for CODEBAY_GITHUB_TOKEN, CODEBAY_CLAUDE_CODE_TOKEN, DATA_DIR and MODE — and routes.ts:775 does mount /debug when MODE is development. The realistic harm path is the one the finding names: a repo-root `.env` is Docker Compose's canonical place for the four secrets docker-compose.yml interpolates, and because the file is tracked-but-unignored, filling it in means the next `git commit -a` pushes live credentials to a public repo while any local `docker build .` bakes them into a layer. `.claude/settings.local.json` is also present and un-dockerignored. Latent rather than live, but it is a real misconfiguration with a plausible path to a MEDIUM outcome, so I am keeping the severity.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-11-23)
