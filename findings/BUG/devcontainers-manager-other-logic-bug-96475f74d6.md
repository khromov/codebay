# [BUG] check() reports a permanent failing health row when the injection intentionally skipped

**File:** [`src/container-injections/claude-model.ts`](https://github.com/khromov/codebay/blob/deepsec/src/container-injections/claude-model.ts#L28-L41) (lines 28, 29, 40, 41)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** medium  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

apply() returns early without writing anything when hostClaudeModel() is null — which happens in two routine cases: the host's ~/.claude/settings.json has no `model` key (the default for most users), or appOwnsModel() is true because Codebay's own 'manual model override' / 'custom endpoint' setting is on, in which case the model is deliberately delivered as an ANTHROPIC_MODEL env var by claude-code-models/claude-code-custom rather than via settings.json. check() nevertheless demands a non-empty settings.model string, so it returns false and HealthBox.svelte renders a cross with '—' against 'model default' (src/components/HealthBox.svelte:36-41) for an injection that correctly did nothing. Unlike claude-statusline, this injection declares no `auth` block, so there is no setup-UI chip to explain the cross. The sibling injection added in the same area gets this right: claudeOutputStyle.check does `expected === null ? actual == null : actual === expected`. The inverse is also unchecked — once a user runs /model inside the container, check() still passes on mere presence, so it green-lights a value that no longer matches the host.

## Recommendation

Mirror claudeOutputStyle.check: `const expected = await hostClaudeModel(); const settings = await readClaudeSettings(target); return expected === null ? true : settings?.model === expected;` (or drop check() entirely so the injection stays out of the health list when it has nothing to assert).

## Revalidation

**Verdict:** true-positive

The asymmetry is exactly as described. `apply()` returns at L29 with no write and no log line when `hostClaudeModel()` is null, while `check()` (L40-41) demands a non-empty `settings.model` string, so the 'model default' row renders a cross with '—' (HealthBox.svelte:35-43 derive, 69-78 render) for an injection that correctly did nothing. Both null paths are routine and the repo's own tests pin them: injections.isolated.test.ts:1160-1168 asserts `hostClaudeModel()` is null when `manual_model_override_enabled` or `custom_endpoint_enabled` is set, and `readHostClaudeSettings` (host-claude.server.ts:23-31) returns null or a settings object with no `model` key for any host that never pinned one — the common default. I verified no other injection supplies a container `settings.model`: grepping `mergeClaudeSettings(` shows only statusLine, outputStyle, attention hooks, no-coauthor, trust and effort patches, and both app-owned paths (claude-code-models.ts:32-41, claude-code-custom.ts:50-65) deliver the model as `ANTHROPIC_MODEL` in a sourced env file instead — claude-code-models doesn't even declare a `check()`, so it draws no row and makes no false claim. `claudeModel` is in the registry unconditionally (injections.server.ts:85, no `modes` filter) and has a `check`, so health.server.ts:49-56 always probes it. The sibling comparison holds verbatim: claude-output-style.ts:81 is `expected === null ? actual == null : actual === expected`, the shape the finding recommends, and injections.isolated.test.ts:147 confirms claude-model deliberately declares no `auth` chip, so nothing in the setup UI explains the cross. The secondary claim is independently true — the presence-only test green-lights a container value that has drifted from the host. One mitigating nuance I weighed: 'cross when skipped' is an established pattern here (custom-env-vars.ts:76 returns false when disabled; host-env-vars.ts:96 and claude-code-custom.ts:111 are false when unconfigured; claude-statusline.ts:112 is false when the host sets no statusLine). But those are either user-toggled opt-ins or carry an auth chip/skip log to explain themselves, whereas claude-model crosses on a condition the user never chose and never sees logged — so this stays a genuine, if cosmetic, reporting defect rather than convention. BUG is the right floor severity; no container functionality is impaired.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-08-02)
