import { afterEach, describe, expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import {
	EXEC_OUTPUT_MAX_BYTES,
	EXEC_STDIN_MAX_BYTES,
	afterMarker,
	execInContainer,
	execTargetFor,
	markerLine
} from './exec.server.ts';

const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

afterEach(() => {
	g.__codebayDocker = undefined;
});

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

	/** A container whose command writes `total` bytes to one stream, produced only as fast as it is read. */
	function chattyContainer(
		total: number,
		to: 'stdout' | 'stderr' = 'stdout'
	): { produced: () => number } {
		let produced = 0;
		const chunk = Buffer.alloc(64 * 1024, 0x61);
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => ({
					start: async () =>
						new Readable({
							read() {
								if (produced >= total) return void this.push(null);
								produced += chunk.length;
								this.push(chunk);
							}
						}),
					modem: {
						demuxStream: (s: Readable, out: NodeJS.WritableStream, err: NodeJS.WritableStream) =>
							s.on('data', (c: Buffer) => (to === 'stdout' ? out : err).write(c))
					},
					inspect: async () => ({ ExitCode: 0 })
				})
			})
		});
		return { produced: () => produced };
	}

	test('stops reading and fails once captured output passes the ceiling', async () => {
		const container = chattyContainer(EXEC_OUTPUT_MAX_BYTES * 8);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res.ok).toBe(false);
		expect(res.error).toContain(`${EXEC_OUTPUT_MAX_BYTES}-byte limit`);
		expect(container.produced()).toBeLessThan(EXEC_OUTPUT_MAX_BYTES * 2);
	});

	test('counts stderr against the ceiling even when stdout is not captured', async () => {
		const container = chattyContainer(EXEC_OUTPUT_MAX_BYTES * 8, 'stderr');
		const res = await execInContainer({ containerId: 'c' }, { script: 'x' });
		expect(res.ok).toBe(false);
		expect(res.error).toContain(`${EXEC_OUTPUT_MAX_BYTES}-byte limit`);
		expect(container.produced()).toBeLessThan(EXEC_OUTPUT_MAX_BYTES * 2);
	});

	test('discards uncaptured stdout instead of buffering it, so a chatty script still succeeds', async () => {
		chattyContainer(EXEC_OUTPUT_MAX_BYTES * 2);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x' });
		expect(res).toEqual({ ok: true, stdout: '' });
	});

	test('returns captured output under the ceiling intact', async () => {
		chattyContainer(1024 * 1024);
		const res = await execInContainer({ containerId: 'c' }, { script: 'x', capture: true });
		expect(res.ok).toBe(true);
		expect(res.stdout.length).toBe(1024 * 1024);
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
