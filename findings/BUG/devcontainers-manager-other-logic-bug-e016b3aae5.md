# [BUG] An ssh:// Docker endpoint is silently downgraded to a plaintext tcp://host:2375 connection

**File:** [`src/lib/docker-client.server.ts`](https://github.com/khromov/codebay/blob/deepsec/src/lib/docker-client.server.ts#L55-L59) (lines 55, 58, 59)
**Project:** devcontainers-manager
**Severity:** BUG  •  **Confidence:** high  •  **Slug:** `other-logic-bug`

## Owners

**Suggested assignee:** `stanislav.khromov+github@gmail.com` _(via last-committer)_

## Finding

parseDockerHost only special-cases `unix://` and `npipe://` (L55-56); everything else is parsed with `new URL` and forced to `{host, port: tls ? 2376 : 2375, protocol: tls ? 'https' : 'http'}` (L58-64). An `ssh://user@host` endpoint — a very common Docker context, and one this code reaches WITHOUT any env var because dockerContextHost() shells out to `docker context inspect` (L30-37) — therefore becomes a cleartext HTTP connection to port 2375 of that host, with the username discarded. docker-modem supports ssh natively (modem.js L47-52 sets `protocol:'ssh'`, `username`, `sshOptions.agent`) but only when it parses DOCKER_HOST itself, which this code bypasses by always passing explicit options. Result for an ssh-context user: the devcontainer CLI boots containers over SSH correctly while every dockerode call (inspect, exec, injections, health, log capture, exec-based agent runs) is aimed at the wrong endpoint — either failing opaquely or, if something else listens on 2375, talking to an unintended daemon in the clear. The same re-implementation also diverges from docker-modem on `tcp://host:2376` (modem infers https from the port; this does not) and on DOCKER_TLS_VERIFY (`!== ''` here vs `=== '1'` there).

## Recommendation

Handle `ssh://` explicitly ({protocol:'ssh', host, port, username, sshOptions:{agent: process.env.SSH_AUTH_SOCK}}), or when the resolved endpoint is ssh:// set process.env.DOCKER_HOST and construct `new Docker()` with no options so docker-modem does the parsing. Mirror modem's port-2376 → https inference and its DOCKER_TLS_VERIFY semantics, and fail loudly on a scheme that cannot be honoured rather than silently rewriting it.

## Revalidation

**Verdict:** true-positive

Confirmed against both sides of the comparison. `parseDockerHost` (docker-client.server.ts:54-67) special-cases only `unix://` and `npipe://`; every other scheme falls through to `new URL(...)` and is forced to `{host: url.hostname, port: url.port || (tls ? 2376 : 2375), protocol: tls ? 'https' : 'http'}`. For `ssh://user@host` that yields `http://host:2375` with the username dropped — a cleartext downgrade of an endpoint that was never meant to be plaintext. I read docker-modem's `defaultOpts()` (node_modules/docker-modem/lib/modem.js:16-76) and the finding's three divergence claims all hold: modem sets `protocol:'ssh'` with `username` and `sshOptions.agent = process.env.SSH_AUTH_SOCK` for `ssh:`; it infers https from `opts.port === '2376'` as well as from TLS_VERIFY; and it gates on `DOCKER_TLS_VERIFY === '1'` where this code uses `(… ?? '') !== ''` (so `DOCKER_TLS_VERIFY=0` flips TLS on here but not there). I also verified the bypass mechanism: `Modem` does `Object.assign({}, defaultOpts(), options)` and then `if (!this.host) this.socketPath = …`, so passing an explicit `host` makes codebay's parse fully authoritative and modem's own ssh handling unreachable. Reachability needs no env var — `resolveDocker()` falls back to `dockerContextHost()`, which shells out to `docker context inspect --format {{.Endpoints.docker.Host}}` and returns whatever the active context holds, including `ssh://`. The practical result for such a user is a split brain: the devcontainer CLI honours the context and boots containers over SSH while every dockerode call (inspect, exec, injections, health, log capture, agent runs) is aimed at the wrong endpoint. Worth adding that the finding understates one consequence — `execInContainer` ships host credentials in the exec's `Env`, and an exec-create body is transmitted before any 404 comes back, so if anything does listen on 2375 those secrets cross the wire in the clear. I'm leaving severity at BUG since the precondition (an ssh:// context plus a listener on 2375) is narrow. No tests or README text cover `parseDockerHost`, so nothing indicates the rewrite is intentional.

## Recent committers (`git log`)

- Stanislav Khromov <stanislav.khromov+github@gmail.com> (2026-09-07)
