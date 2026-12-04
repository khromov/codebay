# Codebay

**Codebay - the devcontainer manager** — a web UI for spinning up isolated devcontainer instances from any local folder or Git repo URL, each running Claude Code in a browser-based VS Code (`code-server`).

## Quick start

Requires [Bun](https://bun.sh) >= 1.4 (Node.js is not supported) and a running Docker daemon (Docker Desktop, Colima, OrbStack…). macOS, Linux and Windows are supported.

On Windows, Docker Desktop must use its **WSL2 backend**, so the workspace copies under `%USERPROFILE%\.codebay\` can be bind-mounted into the Linux daemon. Symlinks in a source folder are copied as regular files rather than recreated, because Windows only permits creating them under Developer Mode — the same thing Git for Windows does by default.

```sh
bunx codebay@latest
```

The UI opens at `http://localhost:6969`. State (SQLite DB + per-instance workspace copies) lives in `~/.codebay`.

## Configuration

- `PORT` — server port (default `6969`)
- `DATA_DIR` — where state lives (default `~/.codebay`)
- `DOCKER_HOST` — Docker socket/URL (defaults to your active Docker context)
- `HOST` — bind address (default `127.0.0.1`). Set `0.0.0.0` to reach codebay from other machines; your instances' forwarded app ports are then published on all interfaces too. Each container's code-server port stays loopback-only regardless; browsers reach an editor only through its own instance origin (see [Instance origins](#instance-origins)), whose ports are bound to `HOST` too. Existing instances need a **Restart** to pick up the new binding. Note that a plain-`http` LAN address is not a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts), so browsers refuse clipboard access there and copying out of an instance's VS Code terminal does nothing — reach codebay over `localhost` (e.g. `ssh -L 6969:localhost:6969 <host>`) or allow the origin under `chrome://flags/#unsafely-treat-insecure-origin-as-secure`.
- `PUBLIC_ORIGIN` — the origin you actually load codebay from (default `http://localhost:<PORT>`). Every form POST — creating an instance, restarting one, saving settings — is checked against it, so reaching the UI at any other address (a LAN IP, a hostname, or a reverse proxy / tunnel that terminates TLS) makes those actions fail with a `403 Cross-site POST form submissions are forbidden` until you set this. Give the exact scheme + host + port your browser shows, with no trailing slash — `PUBLIC_ORIGIN=http://192.168.1.50:6969` or `PUBLIC_ORIGIN=https://codebay.example.com`. Behind a TLS-terminating proxy this is the public `https://` URL, not the loopback address the proxy forwards to.
- `TRUSTED_ORIGINS` — comma-separated extra origins accepted alongside `PUBLIC_ORIGIN`, for when the UI is legitimately reachable at more than one address (e.g. `http://localhost:6969,http://192.168.1.50:6969`)
- `INSTANCE_ORIGIN` — serve every instance's editor under a wildcard host instead of one port per instance, e.g. `https://{id}.codebay.example.com`. For reverse proxies; see [Instance origins](#instance-origins).
- `INSTANCE_PORT` — the port the `INSTANCE_ORIGIN` listener binds (default `PORT + 1`). Unused without `INSTANCE_ORIGIN`.
- `BASIC_AUTH_PASSWORD` — enables HTTP Basic Auth over the whole UI (disabled when unset); required if you bind beyond loopback with `HOST=0.0.0.0`
- `CODEBAY_CLAUDE_CODE_TOKEN` — Claude Code token to inject into every container (e.g. from `claude setup-token`) instead of discovering the host's credentials
- `CODEBAY_GITHUB_TOKEN` — GitHub token to inject instead of reading `gh auth token` from the host
- `DISABLE_OPEN_BROWSER=1` — skip opening the browser on startup

## Instance origins

Whatever an instance serves — code-server, an extension's webview, an app behind code-server's `/proxy/<port>/` — runs as script in your browser. So Codebay serves each instance's editor from **its own origin**, never the UI's and never another instance's: a page in one sandbox can't read the UI, call its API with your credentials, or reach another sandbox. The UI opens an editor with a single-use ticket that the instance origin swaps for an `HttpOnly` cookie of its own, so you are not asked for the password again per instance.

- **Default: one port per instance.** Codebay listens on an extra port per instance (from the 8001–8999 range, bound to `HOST`), and the editor's origin is the hostname you loaded the UI from plus that port — `http://localhost:8002`, `http://192.168.1.50:8002`, … Nothing to configure locally, on a LAN, or with the Docker image (host networking). If you reach Codebay through a single forwarded port (`ssh -L 6969:localhost:6969`), forward the instance ports too, or use `ssh -D` and a SOCKS proxy; the boot log lists them. This mode is plain `http`, so it can't sit behind an `https` UI — browsers refuse to frame `http` inside `https`. **Isolation is weaker here:** cookies are scoped by hostname, not port, so every editor's cookie is also sent to ports a container serves directly (its forwarded ports). A hostile container can collect a sibling's cookie that way and replay it if it can reach Codebay's editor ports — through `host.docker.internal` on Docker Desktop, or when `HOST=0.0.0.0`. For repositories you don't trust, prefer `INSTANCE_ORIGIN` over `https`.
- **Behind a reverse proxy: `INSTANCE_ORIGIN`.** Set `INSTANCE_ORIGIN=https://{id}.codebay.example.com`, point a wildcard DNS name and certificate for `*.codebay.example.com` at your proxy, and forward those hosts — **with the `Host` header preserved** — to `INSTANCE_PORT` (default `PORT + 1`). The instance domain must be a subdomain of the same registrable domain as the UI (`codebay.example.com` → `*.codebay.example.com` works; a different domain makes the editor's cookie third-party, which browsers block).
- **Not supported:** a proxy that exposes one hostname and one port with no wildcard. There is deliberately no same-origin fallback — it is exactly what this isolation removes.

The port Docker publishes for each editor (code-server, or ttyd in terminal mode) stays on `127.0.0.1` and now also requires a per-instance secret that only Codebay's proxy holds, so web pages (including via DNS rebinding) and other programs on the same machine can't use it directly. ttyd only accepts that secret on its command line, so in terminal mode a local user who can list other users' processes can read it. Instances created before this version get their secret on their next **Rebuild**; until then their editor port is open on loopback as before.

## MCP server

Codebay can expose itself to other AI agents over [MCP](https://modelcontextprotocol.io), so an agent
can spin up a sandbox, run Claude Code in it non-interactively, and read back the result.

It is **off by default**. Turn it on under Settings → **MCP server**, then copy the registration line
it shows you:

```sh
claude mcp add --transport http codebay http://localhost:6969/mcp \
  --header "Authorization: Bearer <token>"
```

The endpoint is `/mcp`. It returns `404` while disabled and `401` without a valid bearer token, and
it is the one place that does not use `BASIC_AUTH_PASSWORD` — MCP clients send the token instead.

The tools cover the whole loop: `create_sandbox`, `run_agent`, `get_run`, `list_runs`, `stop_run`,
`get_diff`, `read_file`, `write_file`, `exec_command`, `git_push`, `create_pr`, `get_logs`,
`list_sandboxes`, `get_sandbox`, `rename_sandbox`, `stop_sandbox`, `start_sandbox`,
`rebuild_sandbox`, `add_port_forward`, `remove_port_forward` and `delete_sandbox`. Runs are
asynchronous — `run_agent` hands back a run id and the work continues in the background, surviving a
manager restart. `stop_sandbox` / `start_sandbox` cycle the container without losing the workspace,
and `rebuild_sandbox` recreates it (which is what applies a port forward).

Sandboxes created this way are ordinary instances: they show up on the dashboard with a live
"agent running" line, and you can open the IDE to watch. They persist until an agent (or you)
deletes them.

> **Anything holding the token can create containers and run agents with your GitHub and Claude
> credentials, with permission prompts bypassed inside the container.** Treat it like a password, and
> regenerate it from Settings if it leaks.

## Workspace uploads

Turn on Settings → **Drop files into the workspace** to drag-and-drop or paste files/images onto an
instance and save them under `codebay-inbox/` in its workspace (git-excluded), so Claude Code inside
can `Read` them. Off by default.

## Troubleshooting

- `403 Cross-site POST form submissions are forbidden` when clicking anything that saves — codebay is being reached at an origin other than `http://localhost:<PORT>`. Set `PUBLIC_ORIGIN` to the URL in your browser's address bar and restart (see Configuration).
- `warn: incorrect peer dependency "svelte@5.56.8"` on startup — harmless. It comes from `svelte-french-toast`, whose published peer range predates Svelte 5; the library works correctly on Svelte 5. Nothing to fix.

## Development

```sh
bun install
bun run dev        # dev server, local ./.codebay DATA_DIR, no browser launch
bun run checks     # format + typecheck + tests
```

The repo also ships a Bun devcontainer (`.devcontainer/`) for a containerized setup; it runs a nested Docker daemon, so codebay itself can boot instances from inside it. New to authoring devcontainers? See the general [Devcontainer guide](./DEVCONTAINER_GUIDE.md).

## License

MIT
