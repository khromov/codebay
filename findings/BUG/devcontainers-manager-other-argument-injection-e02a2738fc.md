# [BUG] gitDiff's base is shell-safe but lands in git's option position

**File:** [`src/lib/sandbox-ops.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/sandbox-ops.server.ts#L174) (lines 174)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-argument-injection`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

`const range = opts.base ? ` ${quote(opts.base)}...HEAD` : ...` correctly prevents shell interpretation — `shellSingleQuote` holds even against embedded quotes, since `'` becomes `'\''`. But quoting only settles word splitting; it does not stop git's own argv parser from reading the resulting token as an option.

`get_diff` with `base: "--output=/etc/cron.d/x"` produces `git --no-pager diff '--output=/etc/cron.d/x'...HEAD`, which the shell concatenates into the single argv `--output=/etc/cron.d/x...HEAD`. git honours `--output=`, writing the diff to that attacker-chosen path inside the container rather than treating the value as a revision.

The blast radius stays inside the container, which an `exec_command` caller already controls — so this is not a trust-boundary crossing. It is still a defect: the parameter is documented as "Diff against this ref", and a value that is not a ref should be refused rather than quietly reinterpreted as a git flag. `gitPush` and `createPr` are not affected — their quoted values land in option-*value* position or inside the `refs/heads/` refspec.

## Recommendation

Validate `base` against a ref-name shape (or run `git rev-parse --verify` on it first) before splicing it in, and/or build the range as two argv entries so git cannot read the value as a flag.

## Revalidation

**Verdict:** true-positive

Confirmed, and the finding's own scoping is accurate — which is why I'm accepting it rather than treating it as noise. `shellSingleQuote` (container-files.server.ts:67) is genuinely robust: I worked through `base: "--output=/tmp/pwn' '"` and the `'` → `'\''` escaping keeps the whole value a single shell word, so no word splitting or command substitution is reachable. But quoting is not argv sanitisation. At line 174 the quoted value is concatenated with `...HEAD` into one word in the *first* argument position after `git diff`, i.e. squarely in git's option position, so `base: "--output=/etc/cron.d/x"` yields the single argv `--output=/etc/cron.d/x...HEAD`. git's `--output=` opens that path with mode "w" at parse time, creating/truncating an attacker-named file inside the container (the filename carries a fixed `...HEAD` suffix the attacker cannot shed — the finding states the resulting argv correctly but then describes it loosely as 'that attacker-chosen path'). The command still exits 0, so `get_diff` returns an empty diff and the caller gets no signal that its 'ref' was reinterpreted as a flag. I verified `base` is unvalidated anywhere: tools.server.ts:544-548 only types it as a string with a description, and mcp.isolated.test.ts has no coverage of it. I also checked the finding's claim that the sibling functions are clean, and it holds: `git commit -m <msg>`, `git checkout -B <branch>`, `gh pr create --title/--body/--base <v>` all place the quoted value in option-*value* position, and `gitPush`'s branch is embedded inside `refs/heads/`, so none can be read as a flag. Severity BUG is right: the primitive is an in-container arbitrary file write/truncate, which any `exec_command` caller already has, so there is no trust-boundary crossing — only a parameter that silently does something other than what it documents.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-08)
