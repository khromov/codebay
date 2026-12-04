import { afterEach, describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { readContainerFileResult } from './container-files.server.ts';
import {
	EXEC_OUTPUT_MAX_BYTES,
	EXEC_STDIN_MAX_BYTES,
	afterMarker,
	checkPresence,
	execInContainer,
	execTargetFor,
	markerLine
} from './exec.server.ts';

const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

afterEach(() => {
	g.__codebayDocker = undefined;
});

/**
 * A container whose command writes `head` and then `fill` to one stream until `total` bytes,
 * produced only as fast as it is read.
 */
function chattyContainer(
	total: number,
	opts: { to?: 'stdout' | 'stderr'; head?: string; fill?: string } = {}
): { produced: () => number } {
	let produced = 0;
	const chunk = Buffer.from((opts.fill ?? 'a').repeat(64 * 1024));
	g.__codebayDocker = Promise.resolve({
		getContainer: () => ({
			exec: async () => ({
				start: async () =>
					new Readable({
						read() {
							if (produced >= total) return void this.push(null);
							const next = produced === 0 && opts.head ? Buffer.from(opts.head) : chunk;
							produced += next.length;
							this.push(next);
						}
					}),
				modem: {
					demuxStream: (s: Readable, out: NodeJS.WritableStream, err: NodeJS.WritableStream) =>
						s.on('data', (c: Buffer) => (opts.to === 'stderr' ? err : out).write(c))
				},
				inspect: async () => ({ ExitCode: 0 })
			})
		})
	});
	return { produced: () => produced };
}

describe('execInContainer', () => {
	test('refuses a payload the kernel would reject, before any exec is attempted', async () => {
		let execs = 0;
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => {
					execs++;
					throw new Error('should not be reached');
				}
			})
		});
		const res = await execInContainer(
			{ containerId: 'c' },
			{ script: 'true', stdin: 'x'.repeat(EXEC_STDIN_MAX_BYTES + 1) }
		);
		expect(res.ok).toBe(false);
		expect(res.error).toContain(`${EXEC_STDIN_MAX_BYTES}-byte limit`);
		expect(execs).toBe(0);
	});

	test('measures the limit in UTF-8 bytes, not characters', async () => {
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => {
					throw new Error('should not be reached');
				}
			})
		});
		// Each of these is one character but three bytes.
		const res = await execInContainer(
			{ containerId: 'c' },
			{ script: 'true', stdin: '€'.repeat(Math.ceil(EXEC_STDIN_MAX_BYTES / 3) + 1) }
		);
		expect(res.ok).toBe(false);
		expect(res.error).toContain('exceeds');
	});

	test('stops reading past the ceiling and returns the start, flagged truncated', async () => {
		const container = chattyContainer(EXEC_OUTPUT_MAX_BYTES * 8);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res.truncated).toBe(true);
		expect(res.stdout).toBe('a'.repeat(EXEC_OUTPUT_MAX_BYTES));
		// The command was abandoned mid-run, so its exit was never seen.
		expect(res.ok).toBe(false);
		expect(res.error).toContain(`${EXEC_OUTPUT_MAX_BYTES}-byte limit`);
		expect(container.produced()).toBeLessThan(EXEC_OUTPUT_MAX_BYTES * 2);
	});

	test('counts stderr against the ceiling even when stdout is not captured', async () => {
		const container = chattyContainer(EXEC_OUTPUT_MAX_BYTES * 8, { to: 'stderr' });
		const res = await execInContainer({ containerId: 'c' }, { script: 'x' });
		expect(res).toMatchObject({ ok: false, stdout: '', truncated: true });
		expect(container.produced()).toBeLessThan(EXEC_OUTPUT_MAX_BYTES * 2);
	});

	test('discards uncaptured stdout instead of buffering it, so a chatty script still succeeds', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES * 2);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x' });
		expect(res).toEqual({ ok: true, stdout: '' });
	});

	test('cuts one byte past the ceiling at exactly the ceiling', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES + 1, { head: 'a' });
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res.truncated).toBe(true);
		expect(res.stdout).toBe('a'.repeat(EXEC_OUTPUT_MAX_BYTES));
	});

	test('charges stdout and stderr to one budget', async () => {
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => ({
					start: async () => new Readable({ read() {} }),
					modem: {
						demuxStream: (_s: Readable, out: NodeJS.WritableStream, err: NodeJS.WritableStream) => {
							err.write(Buffer.alloc(EXEC_OUTPUT_MAX_BYTES - 10, 0x65));
							out.write(Buffer.from('o'.repeat(100)));
						}
					},
					inspect: async () => ({ ExitCode: 0 })
				})
			})
		});
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res).toMatchObject({ ok: false, truncated: true, stdout: 'o'.repeat(10) });
	});

	test('a timeout returns what arrived, unflagged', async () => {
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => ({
					start: async () => new Readable({ read() {} }),
					modem: {
						demuxStream: (_s: Readable, out: NodeJS.WritableStream) =>
							out.write(Buffer.from('so far'))
					},
					inspect: async () => ({ ExitCode: 0 })
				})
			})
		});
		const res = await execInContainer(
			{ containerId: 'c' },
			{ script: 'x', capture: true, timeoutMs: 30 }
		);
		expect(res).toEqual({ ok: false, stdout: 'so far', error: 'timed out after 30ms' });
	});

	test('returns output exactly at the ceiling intact and untruncated', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res.ok).toBe(true);
		expect(res.truncated).toBeUndefined();
		expect(res.stdout.length).toBe(EXEC_OUTPUT_MAX_BYTES);
	});
});

describe('readers of framed output treat a truncated exec as a failure', () => {
	test('checkPresence, even when the cut-off output happens to end in a 1', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES * 2, { fill: '1\n' });
		expect(await checkPresence({ containerId: 'c' }, 'x')).toBe(false);
	});

	test('readContainerFileResult, rather than returning the cut-off content as the file', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES * 2, { head: '__CODEBAY_READ__O{"keep":', fill: 'x' });
		const res = await readContainerFileResult({ containerId: 'c' }, { name: 'settings.json' });
		expect(res.ok).toBe(false);
		expect(res.ok ? '' : res.error).toContain('truncated');
	});
});

describe('marker parsing', () => {
	const noisy = 'bash: warning: setlocale failed\n__M__first\n__M__\tsecond\r\ntrailing';

	test('afterMarker takes everything past the last marker', () => {
		expect(afterMarker(noisy, '__M__')).toBe('\tsecond\r\ntrailing');
		expect(afterMarker('nothing here', '__M__')).toBeNull();
	});

	test('markerLine keeps the line untrimmed apart from a CR, so an empty leading field survives', () => {
		expect(markerLine(noisy, '__M__')).toBe('\tsecond');
		expect(markerLine('__M__only', '__M__')).toBe('only');
		expect(markerLine('none', '__M__')).toBeNull();
	});
});

test('execTargetFor carries the resolved remote user through', () => {
	expect(execTargetFor({ container_id: 'abc', remote_user: 'node' })).toEqual({
		containerId: 'abc',
		remoteUser: 'node'
	});
});
