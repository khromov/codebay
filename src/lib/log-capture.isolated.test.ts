import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { InstanceRow } from './db.server.ts';
import { EXEC_OUTPUT_MAX_BYTES, execInContainer } from './exec.server.ts';
import {
	FETCH_CHUNK_BYTES,
	PASS_MAX_FETCHES,
	drainCapture,
	hostFileNameFor,
	parseFetchBlocks,
	parseManifest,
	planFetch,
	runCapturePass
} from './log-capture.server.ts';

describe('parseManifest', () => {
	test('skips login-shell noise before the marker and parses path/size lines', () => {
		const stdout = [
			'profile banner',
			'__CODEBAY_MANIFEST__',
			'/h/.claude',
			'/h/.claude/history.jsonl\t42',
			'/h/.claude/projects/enc/s1.jsonl\t100'
		].join('\n');
		expect(parseManifest(stdout)).toEqual([
			{ path: '/h/.claude/history.jsonl', relPath: 'history.jsonl', size: 42 },
			{
				path: '/h/.claude/projects/enc/s1.jsonl',
				relPath: 'projects/enc/s1.jsonl',
				size: 100
			}
		]);
	});

	test('honours a CLAUDE_CONFIG_DIR that is not ~/.claude', () => {
		const stdout = ['__CODEBAY_MANIFEST__', '/cfg/', '/cfg/projects/enc/s1.jsonl\t7'].join('\n');
		expect(parseManifest(stdout)).toEqual([
			{ path: '/cfg/projects/enc/s1.jsonl', relPath: 'projects/enc/s1.jsonl', size: 7 }
		]);
	});

	test('drops a path outside the reported config dir rather than guessing its layout', () => {
		const stdout = ['__CODEBAY_MANIFEST__', '/h/.claude', '/elsewhere/s1.jsonl\t7'].join('\n');
		expect(parseManifest(stdout)).toEqual([]);
	});

	test('drops a relPath that would climb out of the mirror root', () => {
		const stdout = [
			'__CODEBAY_MANIFEST__',
			'/h/.claude',
			'/h/.claude/../../../../tmp/pwn.jsonl\t7',
			'/h/.claude/projects/../../x.jsonl\t7',
			'/h/.claude/projects/enc/s1.jsonl\t7'
		].join('\n');
		expect(parseManifest(stdout).map((e) => e.relPath)).toEqual(['projects/enc/s1.jsonl']);
	});

	test('drops a size that is negative or not a whole number, since it becomes a `head -c` count', () => {
		const stdout = [
			'__CODEBAY_MANIFEST__',
			'/h/.claude',
			'/h/.claude/projects/enc/neg.jsonl\t-1',
			'/h/.claude/projects/enc/frac.jsonl\t1.5',
			'/h/.claude/projects/enc/huge.jsonl\t1e400',
			'/h/.claude/projects/enc/ok.jsonl\t0'
		].join('\n');
		expect(parseManifest(stdout).map((e) => e.relPath)).toEqual(['projects/enc/ok.jsonl']);
	});

	test('returns nothing when the marker is absent', () => {
		expect(parseManifest('some unrelated output')).toEqual([]);
	});
});

describe('hostFileNameFor', () => {
	test('names history and transcripts with the instance id embedded', () => {
		expect(hostFileNameFor('abc', '/home/node/.claude/history.jsonl')).toBe('history-abc.jsonl');
		expect(hostFileNameFor('abc', '/home/node/.claude/projects/enc/9f2.jsonl')).toBe(
			'transcript-abc-9f2.jsonl'
		);
	});
});

describe('planFetch', () => {
	const manifest = [
		{ path: '/c/.claude/history.jsonl', relPath: 'history.jsonl', size: 50 },
		{ path: '/c/.claude/projects/e/s.jsonl', relPath: 'projects/e/s.jsonl', size: 200 }
	];

	test('sizes against the layout-preserving mirror, not the flat archive name', () => {
		const jobs = planFetch('id', manifest, (rel) => (rel === 'history.jsonl' ? 20 : 200));
		// history grew (append from byte 21); transcript unchanged (skipped).
		expect(jobs).toEqual([
			{
				path: '/c/.claude/history.jsonl',
				relPath: 'history.jsonl',
				hostFileName: 'history-id.jsonl',
				startByte: 21,
				length: 30
			}
		]);
	});

	test('re-pulls a file that shrank below the host mirror', () => {
		const jobs = planFetch('id', manifest, (rel) => (rel === 'projects/e/s.jsonl' ? 999 : 50));
		expect(jobs).toContainEqual({
			path: '/c/.claude/projects/e/s.jsonl',
			relPath: 'projects/e/s.jsonl',
			hostFileName: 'transcript-id-s.jsonl',
			startByte: 1,
			length: 200
		});
	});

	test('spends one fetch budget across files and leaves the rest for the next fetch', () => {
		const jobs = planFetch('id', manifest, () => 0, 120);
		expect(jobs.map((j) => [j.relPath, j.startByte, j.length])).toEqual([
			['history.jsonl', 1, 50],
			['projects/e/s.jsonl', 1, 70]
		]);
		expect(planFetch('id', manifest, () => 0, 50).map((j) => j.relPath)).toEqual(['history.jsonl']);
	});

	test('caps a fresh pull at the default fetch budget', () => {
		const huge = [{ path: '/c/.claude/history.jsonl', relPath: 'history.jsonl', size: 2 ** 40 }];
		expect(planFetch('id', huge, () => 0)[0]?.length).toBe(FETCH_CHUNK_BYTES);
	});
});

describe('parseFetchBlocks', () => {
	test('splits framed blocks and strips base64 line wrapping', () => {
		const b64 = Buffer.from('hello world').toString('base64');
		const wrapped = `${b64.slice(0, 4)}\n${b64.slice(4)}`; // simulate GNU 76-col wrapping
		const stdout = [
			'__CODEBAY_FETCH__',
			`__CODEBAY_FILE__\t/c/a.jsonl`,
			wrapped,
			'__CODEBAY_END__'
		].join('\n');
		const blocks = parseFetchBlocks(stdout);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]?.path).toBe('/c/a.jsonl');
		expect(Buffer.from(blocks[0]?.base64 ?? '', 'base64').toString()).toBe('hello world');
	});
});

// --- Full-pass orchestration against a fake exec + a temp logs dir ---

function row(overrides: Partial<InstanceRow> = {}): InstanceRow {
	return {
		id: 'inst1',
		name: 'demo',
		source_path: '/src/demo',
		workspace_path: '/data/instances/inst1/demo',
		host_port: 8001,
		container_id: 'container1',
		remote_workspace_folder: null,
		status: 'running',
		error: null,
		created_at: 111,
		bridge_token: 'tok',
		remote_user: 'node',
		image_source: null,
		mode: 'ide',
		terminal_split: 0,
		...overrides
	} as InstanceRow;
}

const CFG = '/home/node/.claude';

/** A fake `execInContainer` backed by an in-memory container filesystem. */
function fakeExec(files: Map<string, Buffer>): typeof execInContainer {
	return (async (_target, opts) => {
		if (opts.script.includes('__CODEBAY_MANIFEST__')) {
			const lines = ['boot noise', '__CODEBAY_MANIFEST__', CFG];
			for (const [path, buf] of files) lines.push(`${path}\t${buf.length}`);
			return { ok: true, stdout: lines.join('\n') };
		}
		// Fetch: opts.args = ['fetch', path1, start1, length1, path2, start2, length2, ...]
		const args = opts.args ?? [];
		const out = ['__CODEBAY_FETCH__'];
		for (let i = 1; i + 2 < args.length; i += 3) {
			const path = args[i]!;
			const start = Number(args[i + 1]);
			const buf = files.get(path) ?? Buffer.alloc(0);
			// tail -c +N is 1-indexed; head -c caps the length.
			const slice = buf.subarray(start - 1, start - 1 + Number(args[i + 2]));
			out.push(`__CODEBAY_FILE__\t${path}`, slice.toString('base64'), '__CODEBAY_END__');
		}
		// Mirror the real helper trimming trailing whitespace off captured stdout.
		return { ok: true, stdout: out.join('\n').trim() };
	}) as typeof execInContainer;
}

describe('runCapturePass', () => {
	let logsDir: string;
	let mirrorDir: string;
	afterEach(() => {
		if (logsDir) rmSync(logsDir, { recursive: true, force: true });
		if (mirrorDir) rmSync(mirrorDir, { recursive: true, force: true });
	});

	function dirs() {
		logsDir = mkdtempSync(join(tmpdir(), 'codebay-logs-'));
		mirrorDir = mkdtempSync(join(tmpdir(), 'codebay-mirror-'));
	}

	const HIST = `${CFG}/history.jsonl`;
	const SESS = `${CFG}/projects/enc/s1.jsonl`;

	test('mirrors files, appends incrementally, rolls over on shrink, and indexes', async () => {
		dirs();
		const files = new Map<string, Buffer>([
			[HIST, Buffer.from('h1\n')],
			[SESS, Buffer.from('line1\nline2\n')]
		]);
		const deps = { exec: fakeExec(files), logsDir, mirrorDir };
		const histPath = join(logsDir, 'history-inst1.jsonl');
		const sessPath = join(logsDir, 'transcript-inst1-s1.jsonl');

		const mirroredSess = join(mirrorDir, 'projects', 'enc', 's1.jsonl');

		// First pass: full copy of both files.
		await runCapturePass(row(), deps);
		expect(readFileSync(histPath, 'utf8')).toBe('h1\n');
		expect(readFileSync(sessPath, 'utf8')).toBe('line1\nline2\n');
		// The mirror keeps the container's own layout, so it can be mounted straight back in.
		expect(readFileSync(join(mirrorDir, 'history.jsonl'), 'utf8')).toBe('h1\n');
		expect(readFileSync(mirroredSess, 'utf8')).toBe('line1\nline2\n');

		// Container transcript grows: only the delta is appended.
		files.set(SESS, Buffer.from('line1\nline2\nline3\n'));
		await runCapturePass(row(), deps);
		expect(readFileSync(sessPath, 'utf8')).toBe('line1\nline2\nline3\n');
		expect(readFileSync(mirroredSess, 'utf8')).toBe('line1\nline2\nline3\n');

		// Container transcript shrinks (rebuild): the mirror is archived, not overwritten.
		files.set(SESS, Buffer.from('fresh\n'));
		await runCapturePass(row(), deps);
		expect(readFileSync(sessPath, 'utf8')).toBe('fresh\n');
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.1.jsonl'), 'utf8')).toBe(
			'line1\nline2\nline3\n'
		);
		// The mirror tracks the container instead, so it is replaced rather than archived.
		expect(readFileSync(mirroredSess, 'utf8')).toBe('fresh\n');
		expect(existsSync(join(mirrorDir, 'projects', 'enc', 's1.1.jsonl'))).toBe(false);

		// A second rebuild archives alongside the first rather than clobbering it.
		files.set(SESS, Buffer.from('r2\n'));
		await runCapturePass(row(), deps);
		expect(readFileSync(sessPath, 'utf8')).toBe('r2\n');
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.1.jsonl'), 'utf8')).toBe(
			'line1\nline2\nline3\n'
		);
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.2.jsonl'), 'utf8')).toBe('fresh\n');

		// Index maps the opaque filenames back to the instance.
		const index = JSON.parse(readFileSync(join(logsDir, 'index.json'), 'utf8'));
		expect(index.inst1.name).toBe('demo');
		expect(index.inst1.source_path).toBe('/src/demo');
	});

	test('rolls a pre-mirror flat archive over instead of appending the whole file onto it', async () => {
		dirs();
		// An instance captured before the per-instance mirror existed: archive populated, mirror empty.
		const histPath = join(logsDir, 'history-inst1.jsonl');
		const sessPath = join(logsDir, 'transcript-inst1-s1.jsonl');
		writeFileSync(histPath, 'h1\n');
		writeFileSync(sessPath, 'line1\nline2\n');
		const files = new Map<string, Buffer>([
			[HIST, Buffer.from('h1\n')],
			[SESS, Buffer.from('line1\nline2\n')]
		]);

		await runCapturePass(row(), { exec: fakeExec(files), logsDir, mirrorDir });

		expect(readFileSync(histPath, 'utf8')).toBe('h1\n');
		expect(readFileSync(sessPath, 'utf8')).toBe('line1\nline2\n');
		expect(readFileSync(join(logsDir, 'history-inst1.1.jsonl'), 'utf8')).toBe('h1\n');
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.1.jsonl'), 'utf8')).toBe(
			'line1\nline2\n'
		);
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'), 'utf8')).toBe(
			'line1\nline2\n'
		);
	});

	test('a brand-new instance gets a single archive generation on its first pass', async () => {
		dirs();
		const files = new Map<string, Buffer>([[SESS, Buffer.from('line1\n')]]);
		await runCapturePass(row(), { exec: fakeExec(files), logsDir, mirrorDir });
		expect(readdirSync(logsDir).sort()).toEqual(['index.json', 'transcript-inst1-s1.jsonl']);
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.jsonl'), 'utf8')).toBe('line1\n');
	});

	test('is a no-op that still indexes when there are no Claude files', async () => {
		dirs();
		await runCapturePass(row(), { exec: fakeExec(new Map()), logsDir, mirrorDir });
		const index = JSON.parse(readFileSync(join(logsDir, 'index.json'), 'utf8'));
		expect(index.inst1).toBeDefined();
	});

	test('does nothing without a container id', async () => {
		dirs();
		let called = false;
		const exec = (async () => {
			called = true;
			return { ok: true, stdout: '' };
		}) as typeof execInContainer;
		expect(await runCapturePass(row({ container_id: null }), { exec, logsDir, mirrorDir })).toBe(
			false
		);
		expect(called).toBe(false);
	});

	test('drains a file bigger than one fetch in bounded, timed-out execs', async () => {
		dirs();
		// The real manifest + fetch scripts, run in a local bash against a temp config dir.
		const cfg = mkdtempSync(join(tmpdir(), 'codebay-cfg-'));
		const big = Buffer.alloc(FETCH_CHUNK_BYTES * 5 + 123, 0x62);
		mkdirSync(join(cfg, 'projects', 'enc'), { recursive: true });
		writeFileSync(join(cfg, 'projects', 'enc', 's1.jsonl'), big);
		const calls: { bytes: number; timeoutMs?: number }[] = [];
		const exec = (async (_target, opts) => {
			const res = Bun.spawnSync(['bash', '-c', opts.script, ...(opts.args ?? [])], {
				env: { ...process.env, CLAUDE_CONFIG_DIR: cfg }
			});
			const stdout = res.stdout.toString().trim();
			calls.push({ bytes: stdout.length, timeoutMs: opts.timeoutMs });
			return { ok: res.exitCode === 0, stdout };
		}) as typeof execInContainer;
		try {
			await runCapturePass(row(), { exec, logsDir, mirrorDir });
		} finally {
			rmSync(cfg, { recursive: true, force: true });
		}
		// Manifest, six fetches to drain it, nothing past that.
		expect(calls).toHaveLength(7);
		for (const call of calls) {
			// One budget's worth of base64 (4/3, plus line wrapping), and well under the exec ceiling.
			expect(call.bytes).toBeLessThan(FETCH_CHUNK_BYTES * 1.4);
			expect(call.bytes).toBeLessThan(EXEC_OUTPUT_MAX_BYTES);
			expect(call.timeoutMs).toBeGreaterThan(0);
		}
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl')).equals(big)).toBe(true);
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.jsonl')).equals(big)).toBe(true);
	});

	test('re-pulls a shrunk file bigger than one fetch: one roll-over, then appends', async () => {
		dirs();
		const old = Buffer.alloc(FETCH_CHUNK_BYTES * 2, 0x61);
		const fresh = Buffer.alloc(FETCH_CHUNK_BYTES + 1000, 0x62);
		const files = new Map<string, Buffer>([[SESS, old]]);
		const deps = { exec: fakeExec(files), logsDir, mirrorDir };
		await runCapturePass(row(), deps);
		files.set(SESS, fresh);
		await runCapturePass(row(), deps);
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl')).equals(fresh)).toBe(true);
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.jsonl')).equals(fresh)).toBe(true);
		expect(readFileSync(join(logsDir, 'transcript-inst1-s1.1.jsonl')).equals(old)).toBe(true);
		expect(existsSync(join(logsDir, 'transcript-inst1-s1.2.jsonl'))).toBe(false);
	});

	test('stops at the manifest size, so a file growing mid-pass is picked up next time', async () => {
		dirs();
		const files = new Map<string, Buffer>([[SESS, Buffer.from('one\n')]]);
		const inner = fakeExec(files);
		const exec = (async (target, opts) => {
			const res = await inner(target, opts);
			if (opts.script.includes('__CODEBAY_MANIFEST__')) files.set(SESS, Buffer.from('one\ntwo\n'));
			return res;
		}) as typeof execInContainer;
		await runCapturePass(row(), { exec, logsDir, mirrorDir });
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'), 'utf8')).toBe('one\n');
		await runCapturePass(row(), { exec, logsDir, mirrorDir });
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'), 'utf8')).toBe('one\ntwo\n');
	});

	/** A container that claims a `claimed`-byte file but hands over only `perFetch` bytes per fetch. */
	function stingyExec(
		perFetch: number,
		claimed = 2 ** 40
	): { exec: typeof execInContainer; fetches: () => number } {
		let fetches = 0;
		const exec = (async (_target, opts) => {
			if (opts.script.includes('__CODEBAY_MANIFEST__')) {
				return {
					ok: true,
					stdout: ['__CODEBAY_MANIFEST__', CFG, `${SESS}\t${claimed}`].join('\n')
				};
			}
			fetches++;
			const b64 = Buffer.alloc(perFetch, 0x63).toString('base64');
			return {
				ok: true,
				stdout: ['__CODEBAY_FETCH__', `__CODEBAY_FILE__\t${SESS}`, b64, '__CODEBAY_END__'].join(
					'\n'
				)
			};
		}) as typeof execInContainer;
		return { exec, fetches: () => fetches };
	}

	test('ends a pass after a bounded number of fetches, however much is left', async () => {
		dirs();
		const container = stingyExec(1);
		expect(await runCapturePass(row(), { exec: container.exec, logsDir, mirrorDir })).toBe(true);
		expect(container.fetches()).toBe(PASS_MAX_FETCHES);
	});

	test('a final drain runs past the periodic fetch limit until it has everything', async () => {
		dirs();
		const claimed = PASS_MAX_FETCHES + 10;
		const container = stingyExec(1, claimed);
		await drainCapture(row(), { exec: container.exec, logsDir, mirrorDir });
		expect(container.fetches()).toBe(claimed);
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'))).toHaveLength(claimed);
	});

	test('a pass with a time limit stops there, however much is left', async () => {
		dirs();
		const container = stingyExec(1);
		const started = Date.now();
		await runCapturePass(
			row(),
			{ exec: container.exec, logsDir, mirrorDir },
			{ fetches: Infinity, ms: 50 }
		);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(container.fetches()).toBeGreaterThan(0);
	});

	test('ends a pass when a fetch makes no progress, e.g. the file shrank since the manifest', async () => {
		dirs();
		const container = stingyExec(0);
		await runCapturePass(row(), { exec: container.exec, logsDir, mirrorDir });
		expect(container.fetches()).toBe(1);
	});

	test('writes nothing from a fetch the real exec truncated, though its cut-off frame would parse', async () => {
		dirs();
		const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };
		// A container whose fetch reply opens a valid frame, then floods past the exec ceiling.
		const reply = (script: string) =>
			script.includes('__CODEBAY_MANIFEST__')
				? `__CODEBAY_MANIFEST__\n${CFG}\n${SESS}\t100\n`
				: `__CODEBAY_FETCH__\n__CODEBAY_FILE__\t${SESS}\n` +
					'QUFB'.repeat(EXEC_OUTPUT_MAX_BYTES / 2);
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async ({ Cmd }: { Cmd: string[] }) => ({
					start: async () => {
						const s = new PassThrough();
						queueMicrotask(() => s.end(reply(Cmd[2]!)));
						return s;
					},
					modem: {
						demuxStream: (s: PassThrough, out: NodeJS.WritableStream) => {
							s.on('data', (c) => out.write(c));
							s.resume();
						}
					},
					inspect: async () => ({ ExitCode: 0 })
				})
			})
		});
		try {
			await runCapturePass(row(), { logsDir, mirrorDir });
		} finally {
			g.__codebayDocker = undefined;
		}
		expect(existsSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'))).toBe(false);
		expect(existsSync(join(logsDir, 'transcript-inst1-s1.jsonl'))).toBe(false);
	});

	test('reports a failed pass so the capture chain can self-terminate', async () => {
		dirs();
		const exec = (async () => ({
			ok: false,
			stdout: '',
			error: 'no such container'
		})) as typeof execInContainer;
		expect(await runCapturePass(row(), { exec, logsDir, mirrorDir })).toBe(false);
	});
});

describe('one capture pass at a time per instance', () => {
	const SESS = `${CFG}/projects/enc/s1.jsonl`;
	const made: string[] = [];
	afterEach(() => {
		for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function scratch(): { logsDir: string; mirrorDir: string } {
		const logsDir = mkdtempSync(join(tmpdir(), 'codebay-logs-'));
		const mirrorDir = mkdtempSync(join(tmpdir(), 'codebay-mirror-'));
		made.push(logsDir, mirrorDir);
		return { logsDir, mirrorDir };
	}

	/** Holds each fetch until a second one arrives (or briefly, if none can), so racing passes overlap. */
	function overlappingExec(files: Map<string, Buffer>): typeof execInContainer {
		const inner = fakeExec(files);
		let release: (() => void) | null = null;
		return (async (target, opts) => {
			if (opts.script.includes('__CODEBAY_FETCH__')) {
				if (release) {
					release();
					release = null;
				} else {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(() => {
							release = null;
							resolve();
						}, 50);
						release = () => {
							clearTimeout(timer);
							resolve();
						};
					});
				}
			}
			return inner(target, opts);
		}) as typeof execInContainer;
	}

	/** Every file in the flat archive, so a junk roll-over generation shows up as an extra name. */
	const archiveNames = (logsDir: string) => readdirSync(logsDir).sort();

	test('a final drain racing a periodic pass appends each byte once', async () => {
		const { logsDir, mirrorDir } = scratch();
		const mirror = join(mirrorDir, 'projects', 'enc', 's1.jsonl');
		const archive = join(logsDir, 'transcript-inst1-s1.jsonl');
		// Already captured up to line1; line2 is the delta both passes see.
		mkdirSync(dirname(mirror), { recursive: true });
		writeFileSync(mirror, 'line1\n');
		writeFileSync(archive, 'line1\n');
		const files = new Map<string, Buffer>([[SESS, Buffer.from('line1\nline2\n')]]);
		const deps = { exec: overlappingExec(files), logsDir, mirrorDir };

		await Promise.all([runCapturePass(row(), deps), drainCapture(row(), deps)]);

		expect(readFileSync(mirror, 'utf8')).toBe('line1\nline2\n');
		expect(readFileSync(archive, 'utf8')).toBe('line1\nline2\n');
		expect(archiveNames(logsDir)).toEqual(['index.json', 'transcript-inst1-s1.jsonl']);
		// The queue lets go of an instance once it drains, so the pinned maps can't grow.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const pinned = globalThis as unknown as {
			__codebayCapturePasses: Map<string, unknown>;
			__codebayCaptureDrains: Map<string, number>;
		};
		expect(pinned.__codebayCapturePasses.has('inst1')).toBe(false);
		expect(pinned.__codebayCaptureDrains.has('inst1')).toBe(false);
	});

	test('a drain cuts the periodic pass ahead of it short at its next fetch', async () => {
		const { logsDir, mirrorDir } = scratch();
		// A container handing over one byte per fetch, so the periodic pass alone would run all its fetches.
		const claimed = PASS_MAX_FETCHES + 10;
		let fetches = 0;
		let fetchesBeforeDrain = -1;
		let manifests = 0;
		let drain: Promise<boolean> | undefined;
		const exec = (async (_target, opts) => {
			if (opts.script.includes('__CODEBAY_MANIFEST__')) {
				if (++manifests === 2) fetchesBeforeDrain = fetches;
				return {
					ok: true,
					stdout: ['__CODEBAY_MANIFEST__', CFG, `${SESS}\t${claimed}`].join('\n')
				};
			}
			// The stop arrives while the periodic pass is on its second fetch.
			if (++fetches === 2) drain = drainCapture(row(), deps);
			const b64 = Buffer.from('c').toString('base64');
			return {
				ok: true,
				stdout: ['__CODEBAY_FETCH__', `__CODEBAY_FILE__\t${SESS}`, b64, '__CODEBAY_END__'].join(
					'\n'
				)
			};
		}) as typeof execInContainer;
		const deps = { exec, logsDir, mirrorDir };

		await runCapturePass(row(), deps);
		await drain;

		expect(fetchesBeforeDrain).toBe(2);
		expect(fetches).toBe(claimed);
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'))).toHaveLength(claimed);
	});

	test('20 racing pairs over a multi-fetch backlog leave both copies byte-exact', async () => {
		let corrupt = 0;
		for (let trial = 0; trial < 20; trial++) {
			const { logsDir, mirrorDir } = scratch();
			const content = Buffer.alloc(FETCH_CHUNK_BYTES * 2 + 1000, 0x61 + (trial % 26));
			const files = new Map<string, Buffer>([[SESS, content]]);
			const inner = fakeExec(files);
			// Random latency per exec, so the two passes interleave differently every trial.
			const exec = (async (target, opts) => {
				await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
				return inner(target, opts);
			}) as typeof execInContainer;
			const deps = { exec, logsDir, mirrorDir };
			await Promise.all([runCapturePass(row(), deps), drainCapture(row(), deps)]);
			const mirror = readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'));
			const archive = readFileSync(join(logsDir, 'transcript-inst1-s1.jsonl'));
			const extra = archiveNames(logsDir).length !== 2;
			if (!mirror.equals(content) || !archive.equals(content) || extra) corrupt++;
			for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
		}
		expect(corrupt).toBe(0);
	}, 30_000);

	test('a pass that throws does not stall the ones queued behind it', async () => {
		const { logsDir, mirrorDir } = scratch();
		const files = new Map<string, Buffer>([[SESS, Buffer.from('line1\n')]]);
		const exec = (async () => {
			throw new Error('docker went away');
		}) as typeof execInContainer;
		const failing = runCapturePass(row(), { exec, logsDir, mirrorDir });
		const next = drainCapture(row(), { exec: fakeExec(files), logsDir, mirrorDir });
		await expect(failing).rejects.toThrow('docker went away');
		expect(await next).toBe(true);
		expect(readFileSync(join(mirrorDir, 'projects', 'enc', 's1.jsonl'), 'utf8')).toBe('line1\n');
	});
});
