# [MEDIUM] DATA_DIR and the SQLite DB are created with default permissions despite holding live credentials

**File:** [`src/lib/config.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/config.server.ts#L32-L158) (lines 32, 158)
**Project:** devcontainers-manager
**Severity:** MEDIUM  •  **Confidence:** medium  •  **Slug:** `other-info-disclosure`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

DATA_DIR is created with `mkdirSync(DATA_DIR, { recursive: true })` and no mode (L32, and again in db.server.ts L54 and devcontainerCwd L158), and the database is opened with `new Database(DB_PATH, { create: true })` (db.server.ts L55) — so with a typical umask 022 the directory lands 0755 and app.sqlite 0644. The MOCHI_KEY file is the only artefact written with `{ mode: 0o600 }` (L33), which shows the intent was there.

That DB holds, in plaintext, `mcp_token` (a bearer token that grants the full MCP control plane: create sandboxes, exec arbitrary commands, read/write files, push branches), `manual_github_token`, `manual_claude_code_token`, `custom_endpoint_token`, the freeform custom env secrets, and every instance's `bridge_token`. Beside it sit `<DATA_DIR>/logs/*.jsonl` — mirrored Claude transcripts. On any host where another local account can traverse the parent directory (a shared Linux box, a CI runner, the DooD image's bind-mounted `/opt/codebay`), all of that is world-readable. This is distinct from the accepted "tokens are stored in plaintext" trade-off: the gap here is file mode, which costs nothing to fix.

## Recommendation

Create DATA_DIR (and logs/, instances/) with mode 0o700, and chmod the SQLite file plus its -wal/-shm siblings to 0o600 after `open()`.

## Revalidation

**Verdict:** true-positive

Confirmed by reading every creation site. `mkdirSync(DATA_DIR, { recursive: true })` appears with no `mode` at config.server.ts:32, again at db.server.ts:54, and again in `devcontainerCwd()` at config.server.ts:158 — so with a typical umask 022 the directory lands 0755. `new Database(DB_PATH, { create: true })` (db.server.ts:55) leaves SQLite's default 0644 on `app.sqlite` (and its `-wal`/`-shm` siblings). I grepped every `chmod`/`mode:` in `src/` and `bin/`: the only host-side artefact written restrictively is the MOCHI_KEY at `{ mode: 0o600 }` (config.server.ts:33) — the intent was clearly there and simply was not carried to the DB. The contents justify the concern: the `options` table holds `mcp_token` (a bearer token granting the whole MCP control plane — create sandboxes, exec arbitrary commands, read/write files, push branches), `manual_github_token`, `manual_claude_code_token`, `custom_endpoint_token` and the freeform custom env secrets, and `instances` holds every `bridge_token`; `<DATA_DIR>/logs/*.jsonl` holds mirrored Claude transcripts beside it. On any host where another local account can traverse the parent — a shared Linux box, a CI runner, or the DooD image's bind-mounted `/opt/codebay` at an identical host↔container path — all of that is world-readable. This is correctly distinguished from the documented 'tokens are stored in plaintext' trade-off: the gap is the file mode, which is a one-line fix. Local-only disclosure caps the severity, so MEDIUM is right.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-30)
