import { Writable } from 'node:stream';
import { getDocker } from './docker-client.server.ts';

export interface ExecTarget {
	containerId: string;
	remoteUser?: string | null;
}

/**
 * Ceiling on what one exec may buffer on the host, shared by stdout and stderr: the container
 * controls its output (its login profile runs before every script), so nothing else bounds it.
 */
export const EXEC_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

function collector(
	budget: { left: number },
	overflow: () => void
): { stream: Writable; text: () => string } {
	const chunks: Buffer[] = [];
	return {
		stream: new Writable({
			write(chunk: Buffer, _enc, cb) {
				if (budget.left > 0) chunks.push(Buffer.from(chunk.subarray(0, budget.left)));
				budget.left -= chunk.length;
				if (budget.left < 0) overflow();
				cb();
			}
		}),
		text: () => Buffer.concat(chunks).toString('utf8')
	};
}

const discard = (): Writable => new Writable({ write: (_chunk, _enc, cb) => cb() });

const STDIN_ENV = '__CODEBAY_EXEC_STDIN';
const STDIN_VAR = 'CODEBAY_STDIN';

/**
 * Linux rejects any single argv/env string over 128 KiB (`MAX_ARG_STRLEN`), and the stdin carrier
 * is one env entry — so this, minus headroom for the name, is the hard ceiling on any payload.
 */
export const EXEC_STDIN_MAX_BYTES = 128 * 1024 - 1024;

/** The largest UTF-8 payload that still fits the carrier once base64 has inflated it by 4/3. */
export const EXEC_STDIN_MAX_BYTES_BASE64 = Math.floor((EXEC_STDIN_MAX_BYTES / 4) * 3);

/** Builds the exec target from an instance row; `container_id` must already be known non-null. */
export function execTargetFor(row: {
	container_id: string | null;
	remote_user: string | null;
}): ExecTarget {
	return { containerId: row.container_id!, remoteUser: row.remote_user };
}

/** Everything after the last `marker`, or null when absent — login-shell profile noise precedes every script's own output. */
export function afterMarker(stdout: string, marker: string): string | null {
	const at = stdout.lastIndexOf(marker);
	return at === -1 ? null : stdout.slice(at + marker.length);
}

/** Just the marker's own line, untrimmed — an empty leading field is meaningful to some callers. */
export function markerLine(stdout: string, marker: string): string | null {
	const rest = afterMarker(stdout, marker);
	if (rest === null) return null;
	const nl = rest.indexOf('\n');
	return (nl === -1 ? rest : rest.slice(0, nl)).replace(/\r$/, '');
}

/**
 * Real exec stdin is unusable on Bun — dockerode's hijack path needs an `upgrade` event
 * Bun never emits, and `openStdin` needs full-duplex client HTTP Bun also lacks.
 */
function wrapWithStdin(script: string): string {
	// The carrier is an env var (never argv, so never in `ps`) and is unset so children don't inherit it.
	return `${STDIN_VAR}="$${STDIN_ENV}"; unset ${STDIN_ENV}\n${script}`;
}

/**
 * The timeout is a host-side backstop only: the container process keeps running, so a caller that
 * needs the command itself killed must also wrap it in the container's own `timeout`.
 */
function streamEnded(
	stream: NodeJS.ReadableStream,
	timeoutMs: number | undefined,
	truncated: AbortSignal
): Promise<'end' | 'timeout' | 'truncated'> {
	return new Promise((resolve, reject) => {
		const timer = timeoutMs ? setTimeout(() => resolve('timeout'), timeoutMs) : null;
		const settle = (fn: () => void) => {
			if (timer) clearTimeout(timer);
			fn();
		};
		truncated.addEventListener('abort', () => settle(() => resolve('truncated')));
		stream.on('end', () => settle(() => resolve('end')));
		stream.on('error', (e) => settle(() => reject(e)));
	});
}

/**
 * The one place the `bash -lc` container-exec pattern lives; every injection goes through it.
 * `stdin` reaches the script as `$CODEBAY_STDIN`, and `args` as `$0`, `$1`, ….
 */
export async function execInContainer(
	target: ExecTarget,
	opts: { script: string; stdin?: string; args?: string[]; capture?: boolean; timeoutMs?: number }
): Promise<{
	ok: boolean;
	stdout: string;
	error?: string;
	/** Output passed `EXEC_OUTPUT_MAX_BYTES`: `stdout` is its start, and `ok` is false since the command was abandoned, not finished. */
	truncated?: boolean;
}> {
	const user = target.remoteUser?.trim() || 'root';
	const hasStdin = opts.stdin !== undefined;
	const stdinBytes = hasStdin ? Buffer.byteLength(opts.stdin!, 'utf8') : 0;
	if (stdinBytes > EXEC_STDIN_MAX_BYTES) {
		// The kernel would fail the exec with an opaque E2BIG; say what the limit actually is.
		return {
			ok: false,
			stdout: '',
			error: `payload of ${stdinBytes} bytes exceeds the ${EXEC_STDIN_MAX_BYTES}-byte limit a container exec can carry`
		};
	}
	try {
		const exec = await (await getDocker()).getContainer(target.containerId).exec({
			Cmd: [
				'bash',
				'-lc',
				hasStdin ? wrapWithStdin(opts.script) : opts.script,
				...(opts.args ?? [])
			],
			User: user,
			Env: hasStdin ? [`${STDIN_ENV}=${opts.stdin}`] : undefined,
			AttachStdout: true,
			AttachStderr: true,
			Tty: false // multiplexes stdout/stderr so the demux below can separate them
		});
		const stream = await exec.start({});

		const budget = { left: EXEC_OUTPUT_MAX_BYTES };
		const truncation = new AbortController();
		// Stopped right here rather than after the await, since a buffered stream keeps flowing until then.
		const truncate = () => {
			truncation.abort();
			stream.destroy();
		};
		const out = collector(budget, truncate);
		const err = collector(budget, truncate);
		const ending = streamEnded(stream, opts.timeoutMs, truncation.signal);
		// Uncaptured stdout is never returned, so a chatty install script needn't count against the ceiling.
		exec.modem.demuxStream(stream, opts.capture ? out.stream : discard(), err.stream);
		const ended = await ending;
		if (ended !== 'end') {
			// Otherwise the exec socket and its demux collectors live on for as long as the command does.
			stream.destroy();
			const stdout = opts.capture ? out.text().trim() : '';
			return ended === 'truncated'
				? {
						ok: false,
						stdout,
						truncated: true,
						error: `output passed the ${EXEC_OUTPUT_MAX_BYTES}-byte limit a container exec can buffer and was truncated; the command may still be running`
					}
				: { ok: false, stdout, error: `timed out after ${opts.timeoutMs}ms` };
		}

		const code = (await exec.inspect()).ExitCode ?? 1;
		const stdout = opts.capture ? out.text().trim() : '';
		return code === 0
			? { ok: true, stdout }
			: { ok: false, stdout, error: err.text().trim() || `exit ${code}` };
	} catch (e) {
		return { ok: false, stdout: '', error: (e as Error).message };
	}
}

/** The shape every injection's `check()` uses: a script that echoes `1` or `0`. */
export async function checkPresence(
	target: ExecTarget,
	script: string,
	args?: string[]
): Promise<boolean> {
	const res = await execInContainer(target, { script, args, capture: true });
	// The login shell's profile noise precedes the probe's echo, so only the last line counts.
	return res.ok && res.stdout.split('\n').at(-1)?.trim() === '1';
}
