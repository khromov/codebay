import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, LOGS_DIR } from './config.server.ts';
import { HOME_PRELUDE } from './container-files.server.ts';
import {
	deleteInstanceRow,
	getRun,
	insertInstance,
	listRuns,
	openRunFor,
	setOption,
	updateRun,
	type InstanceRow
} from './db.server.ts';
import {
	CLEAR_STALE_RUN_MARKER,
	PROMPT_MAX_BYTES,
	pollRunNow,
	runDetail,
	runMirrorPath,
	startRun,
	stopRun
} from './agent-runs.server.ts';

/**
 * Same seam as the other lifecycle tests: seeding the pinned docker slot runs everything against an
 * in-memory stub, so no daemon is involved.
 */
const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

interface ExecCall {
	Cmd: string[];
	User: string;
	Env?: string[];
}

/**
 * Answers poll execs from a scripted queue and everything else (staging, launch) with silence.
 * Keyed off the script rather than call order, so adding a staged file can't shift the sequence.
 */
function fakeDocker(pollReplies: string[] | ((script: string) => string | Promise<string>) = []) {
	const calls: ExecCall[] = [];
	const queue = typeof pollReplies === 'function' ? [] : [...pollReplies];
	const reply = typeof pollReplies === 'function' ? pollReplies : () => queue.shift() ?? '';
	const container = {
		inspect: async () => ({ State: { Running: true } }),
		exec: async (cfg: ExecCall) => {
			calls.push(cfg);
			const body = cfg.Cmd[2]!.includes('__CODEBAY_RUNSTATE__') ? await reply(cfg.Cmd[2]!) : '';
			return {
				start: async () => {
					const s = new PassThrough();
					// Docker multiplexes stdout/stderr; demuxStream is what splits the frames back out,
					// and the stub below just forwards the payload as stdout.
					queueMicrotask(() => s.end(body));
					return s;
				},
				modem: {
					demuxStream: (s: PassThrough, out: NodeJS.WritableStream) => {
						s.on('data', (c) => out.write(c));
						s.resume();
					}
				},
				inspect: async () => ({ ExitCode: 0 })
			};
		}
	};
	g.__codebayDocker = Promise.resolve({ getContainer: () => container });
	return calls;
}

let seq = 0;
function seed(overrides: Partial<InstanceRow> = {}): InstanceRow {
	const row: InstanceRow = {
		id: `run-inst-${++seq}`,
		name: `run-inst-${seq}`,
		source_path: '/src',
		workspace_path: '/ws',
		host_port: 8100 + seq,
		container_id: 'container-run',
		remote_workspace_folder: '/workspaces/proj',
		status: 'running',
		error: null,
		created_at: Date.now(),
		bridge_token: 'tok',
		remote_user: 'node',
		image_source: 'local',
		avatar: null,
		mode: 'terminal',
		terminal_split: 0,
		config_migrated: 1,
		...overrides
	};
	insertInstance(row);
	return row;
}

const scriptOf = (call: ExecCall) => call.Cmd[2]!;
const stdinOf = (call: ExecCall) => call.Env?.[0]?.split('=').slice(1).join('=') ?? '';

/** A framed poll reply, matching what `pollScript` prints in the container. */
function pollReply(opts: {
	exit?: string;
	alive?: string;
	stream?: string | Buffer;
	stderr?: string;
	size?: number;
}) {
	const b64 = Buffer.from(opts.stream ?? '').toString('base64');
	return (
		'bash: warning: setlocale failed\n' + // login-shell noise the parser must skip past
		`__CODEBAY_RUNSTATE__${opts.exit ?? ''}\t${opts.alive ?? '1'}\t${opts.size ?? ''}\n` +
		(opts.stderr ? `__CODEBAY_RUNERR__${opts.stderr}\n` : '') +
		'__CODEBAY_FETCH__\n' +
		`__CODEBAY_FILE__\t/home/node/.codebay/runs/x/stream.jsonl\n${b64}\n__CODEBAY_END__\n`
	);
}

const line = (o: unknown) => JSON.stringify(o) + '\n';

const created: string[] = [];
afterEach(() => {
	for (const id of created.splice(0)) deleteInstanceRow(id);
	g.__codebayDocker = undefined;
});
beforeEach(() => {
	g.__codebayDocker = undefined;
});

describe('startRun', () => {
	test('records the run against the sandbox and queues it', () => {
		fakeDocker();
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'add a readme badge');
		expect(run.status).toBe('queued');
		expect(run.instance_id).toBe(inst.id);
		expect(getRun(run.id)?.prompt).toBe('add a readme badge');
		expect(listRuns(inst.id)).toHaveLength(1);
	});

	test('refuses a second concurrent run, since claude shares one session dir per project', () => {
		fakeDocker();
		const inst = seed();
		created.push(inst.id);
		startRun(inst, 'first');
		expect(() => startRun(inst, 'second')).toThrow(/already has an active run/);
	});

	test('persists the launch options so a run queued before its container exists can still start', () => {
		fakeDocker();
		const inst = seed({ status: 'creating', container_id: null });
		created.push(inst.id);
		const run = startRun(inst, 'wait for me', { model: 'sonnet', maxTurns: 3 });
		expect(JSON.parse(getRun(run.id)!.options!)).toMatchObject({ model: 'sonnet', maxTurns: 3 });
	});

	test('rejects an empty prompt', () => {
		fakeDocker();
		const inst = seed();
		created.push(inst.id);
		expect(() => startRun(inst, '   ')).toThrow(/prompt is required/);
	});

	test('rejects a prompt the exec carrier cannot stage, naming the limit', () => {
		fakeDocker();
		const inst = seed();
		created.push(inst.id);
		expect(() => startRun(inst, 'x'.repeat(PROMPT_MAX_BYTES + 1))).toThrow(
			new RegExp(`at most ${PROMPT_MAX_BYTES}`)
		);
		expect(openRunFor(inst.id)).toBeNull();
	});
});

describe('the staged launcher', () => {
	test('stages the prompt as a file and redirects every fd so the launch exec can return', async () => {
		const calls = fakeDocker();
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'do the thing');
		await pollRunNow(run.id);

		const prompt = calls.find((c) => stdinOf(c) === 'do the thing');
		expect(prompt).toBeDefined();
		expect(scriptOf(prompt!)).toContain('prompt.txt');
		expect(scriptOf(prompt!)).toContain('chmod 600');

		const runSh = calls.find((c) => stdinOf(c).includes('claude -p'));
		expect(runSh).toBeDefined();
		const body = stdinOf(runSh!);
		// A container with no resolved remote user execs as root, where claude refuses the bypass flag.
		expect(body).toContain('IS_SANDBOX=1');
		expect(body).toContain('--dangerously-skip-permissions');
		expect(body).toContain('--output-format stream-json');
		expect(body).toContain("cd '/workspaces/proj'");
		// The exit file must be written atomically, or the poller can read it half-written.
		expect(body).toContain('mv -f "$d/$1.tmp" "$d/$1"');

		const launch = calls.map(scriptOf).find((s) => s.includes('nohup'));
		expect(launch).toContain('>/dev/null 2>&1 </dev/null &');
		expect(launch).toContain('setsid');
	});

	test('splices a tightened permission mode instead of the bypass flag', async () => {
		const calls = fakeDocker();
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'careful now', { permissionMode: 'plan' });
		await pollRunNow(run.id);
		const body = calls.map(stdinOf).find((s) => s.includes('claude -p'))!;
		expect(body).toContain('--permission-mode plan');
		expect(body).not.toContain('--dangerously-skip-permissions');
	});
});

describe('the effort a run carries', () => {
	const hostDir = join(DATA_DIR, 'runs-host-claude');
	beforeEach(() => {
		rmSync(hostDir, { recursive: true, force: true });
		mkdirSync(hostDir, { recursive: true });
		// The maintainer's host: xhigh both top-level and per model, as /effort saves it.
		writeFileSync(
			join(hostDir, 'settings.json'),
			JSON.stringify({
				effortLevel: 'xhigh',
				modelSettings: {
					'claude-opus-5-5': { effortLevel: 'xhigh' },
					'claude-fable-5-2': { effortLevel: 'xhigh' }
				}
			})
		);
		setOption('claude_config_dir', hostDir);
	});
	afterEach(() => {
		setOption('claude_config_dir', '');
		setOption('claude_effort_level', '');
	});

	async function stagedFlags(opts: Parameters<typeof startRun>[2]): Promise<string> {
		const calls = fakeDocker();
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'how hard are you thinking?', opts);
		await pollRunNow(run.id);
		const body = calls.map(stdinOf).find((s) => s.includes('claude -p'))!;
		return body.slice(body.indexOf('claude -p'));
	}

	test('a run with no options inherits the host’s xhigh rather than the medium default', async () => {
		expect(await stagedFlags({})).toContain("--effort 'xhigh'");
	});

	test('a resumed run keeps the configured effort', async () => {
		const flags = await stagedFlags({ resumeSessionId: 'sess-1' });
		expect(flags).toContain("--resume 'sess-1'");
		expect(flags).toContain("--effort 'xhigh'");
	});

	test('a run that names a model keeps the configured effort', async () => {
		const flags = await stagedFlags({ model: 'claude-opus-5-5' });
		expect(flags).toContain("--model 'claude-opus-5-5'");
		expect(flags).toContain("--effort 'xhigh'");
	});

	test('a fixed Codebay level wins over the host’s', async () => {
		setOption('claude_effort_level', 'max');
		expect(await stagedFlags({})).toContain("--effort 'max'");
	});

	test('an explicit effort wins over both', async () => {
		expect(await stagedFlags({ effort: 'low' })).toContain("--effort 'low'");
	});

	test('host levels that differ per model leave the choice to the container’s settings.json', async () => {
		writeFileSync(
			join(hostDir, 'settings.json'),
			JSON.stringify({
				modelSettings: {
					'claude-opus-5-5': { effortLevel: 'xhigh' },
					'claude-sonnet-5-5': { effortLevel: 'low' }
				}
			})
		);
		expect(await stagedFlags({ model: 'sonnet' })).not.toContain('--effort');
	});

	test('the resolved effort is reported on the run, and stays put if the setting changes later', () => {
		fakeDocker();
		const inst = seed({ status: 'creating', container_id: null });
		created.push(inst.id);
		const run = startRun(inst, 'later');
		setOption('claude_effort_level', 'low');
		expect(runDetail(getRun(run.id)!).effort).toBe('xhigh');
	});
});

describe('polling', () => {
	test('reads the exit file before the stream, and mirrors the bytes it fetched', async () => {
		const stream =
			line({ type: 'system', subtype: 'init', session_id: 'sess-9', model: 'claude-opus-5' }) +
			line({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] }
			});
		// Launch, then one in-flight pass, then the terminal pass.
		const calls = fakeDocker([
			pollReply({ stream, alive: '1' }),
			pollReply({
				exit: '0',
				alive: '0',
				stream: line({
					type: 'result',
					subtype: 'success',
					is_error: false,
					result: 'done!',
					num_turns: 4,
					total_cost_usd: 0.1,
					duration_ms: 1234
				})
			})
		]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');

		await pollRunNow(run.id); // launches
		const mid = await pollRunNow(run.id);
		expect(mid?.status).toBe('running');
		expect(mid?.session_id).toBe('sess-9');
		expect(mid?.model).toBe('claude-opus-5');
		expect(mid?.last_activity).toBe('Bash(ls)');

		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('done');
		expect(done?.result).toBe('done!');
		expect(done?.exit_code).toBe(0);
		expect(done?.num_turns).toBe(4);
		expect(done?.cost_usd).toBe(0.1);
		expect(done?.model).toBe('claude-opus-5');
		expect(done?.is_error).toBe(0);

		// The exit read precedes the tail in the script, which is what makes a same-pass exit safe.
		const poll = calls.map(scriptOf).find((s) => s.includes('__CODEBAY_RUNSTATE__'))!;
		expect(poll.indexOf('$d/exit')).toBeLessThan(poll.indexOf('__CODEBAY_FETCH__'));
		// Identity, not a bare `kill -0`: a restarted container reuses low pids.
		expect(poll).toContain('/proc/$pg/cmdline');

		const mirror = runMirrorPath(run.id);
		expect(existsSync(mirror)).toBe(true);
		expect(readFileSync(mirror, 'utf8')).toContain('sess-9');
		rmSync(mirror, { force: true });
	});

	test('folds the terminal state from the mirror, so a chunk this process never fetched still counts', async () => {
		// Two managers on one DATA_DIR leapfrog each other on the mirror; the other one fetched the
		// final chunk, so this poller's exit pass sees the exit code with an empty tail.
		fakeDocker([
			pollReply({ stream: line({ type: 'system', subtype: 'init', session_id: 'sess-10' }) }),
			pollReply({ exit: '0', alive: '0', stream: '' })
		]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id); // launches
		await pollRunNow(run.id); // first chunk
		appendFileSync(
			runMirrorPath(run.id),
			line({
				type: 'result',
				subtype: 'success',
				is_error: false,
				result: 'fetched by the other manager',
				num_turns: 26,
				total_cost_usd: 1.78,
				duration_ms: 500_000
			})
		);

		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('done');
		expect(done?.result).toBe('fetched by the other manager');
		expect(done?.num_turns).toBe(26);
		expect(done?.cost_usd).toBe(1.78);
		expect(done?.duration_ms).toBe(500_000);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a non-zero exit fails the run and reports the container stderr', async () => {
		fakeDocker([pollReply({ exit: '127', alive: '0', stderr: 'claude: not found' })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);
		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('error');
		expect(done?.is_error).toBe(1);
		expect(done?.error).toContain('claude: not found');
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a schema failure keeps the answer and gets its own error, not the exit code', async () => {
		// The reported run: claude answers in plain text, every StructuredOutput call is refused, and
		// claude exits 1 with an empty result — which used to reach the caller as "claude exited 1".
		const rejected = { branch: 'main', what_i_was_doing: 'Added the embed.</what_i_was_doing>' };
		const stream =
			line({
				type: 'assistant',
				message: { content: [{ type: 'text', text: 'Nothing to wrap up.' }] }
			}) +
			line({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: rejected }] }
			}) +
			line({
				type: 'result',
				subtype: 'error_max_structured_output_retries',
				is_error: true,
				result: '',
				num_turns: 8,
				total_cost_usd: 0.75
			});
		fakeDocker([pollReply({ exit: '1', alive: '0', stream })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);

		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('error');
		expect(done?.is_error).toBe(1);
		expect(done?.exit_code).toBe(1);
		expect(done?.error).toBe('structured_output_failed');
		expect(done?.result).toBe('Nothing to wrap up.');
		expect(done?.structured_output).toBeNull();
		expect(JSON.parse(done!.rejected_structured_output!)).toEqual(rejected);
		expect(runDetail(done!).rejected_structured_output).toEqual(rejected);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a dead launcher with no exit file fails the run only after repeated strikes', async () => {
		const gone = pollReply({ alive: '0' });
		fakeDocker([gone, gone, gone, gone, gone, gone]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);

		await pollRunNow(run.id);
		expect(getRun(run.id)?.status).toBe('running'); // one missed beat is not fatal

		for (let i = 0; i < 5; i++) await pollRunNow(run.id);
		const dead = getRun(run.id);
		expect(dead?.status).toBe('error');
		expect(dead?.error).toContain('restarted');
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('fails a queued run whose sandbox never came up', async () => {
		fakeDocker();
		const inst = seed({ status: 'error', container_id: null });
		created.push(inst.id);
		const run = startRun({ ...inst, status: 'stopped' }, 'go');
		const settled = await pollRunNow(run.id);
		expect(settled?.status).toBe('error');
		expect(settled?.error).toContain('not running');
	});
});

describe('a run that exited with more stream than one pass fetches', () => {
	// Big tool results ahead of the terminal event, which is the only place the answer and cost live.
	const answer = { summary: 'refactored' };
	const big = Buffer.from(
		line({ type: 'system', subtype: 'init', session_id: 'sess-big' }) +
			Array.from({ length: 20 }, () =>
				line({
					type: 'user',
					message: { content: [{ type: 'tool_result', content: 'x'.repeat(256 * 1024) }] }
				})
			).join('') +
			line({
				type: 'result',
				subtype: 'success',
				is_error: false,
				result: JSON.stringify(answer),
				structured_output: answer,
				num_turns: 26,
				total_cost_usd: 1.78,
				duration_ms: 500_000
			})
	);

	/** Answers each poll as the real `tail -c +N | head -c CAP` would against an exited run's stream. */
	function exitedWith(stream: Buffer, exit = '0') {
		return (script: string) => {
			const from = Number(/tail -c "\+(\d+)"/.exec(script)![1]) - 1;
			const cap = Number(/head -c (\d+)/.exec(script)?.[1] ?? Infinity);
			return pollReply({
				exit,
				alive: '0',
				stream: stream.subarray(from, from + cap),
				size: stream.length
			});
		};
	}

	test('keeps polling until the mirror holds the whole stream, then folds the answer', async () => {
		// The manager was down while the run finished, so its first pass finds the exit, megabytes
		// unread, and the run past its timeout — which a run claude has already left must not hit.
		fakeDocker(exitedWith(big));
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}', timeoutMs: 60_000 });
		await pollRunNow(run.id); // launches
		updateRun(run.id, { started_at: Date.now() - 2 * 60_000 });

		expect((await pollRunNow(run.id))?.status).toBe('running');
		for (let i = 0; i < 10 && getRun(run.id)?.status === 'running'; i++) await pollRunNow(run.id);

		const done = getRun(run.id)!;
		expect(done.status).toBe('done');
		expect(done.exit_code).toBe(0);
		expect(done.result).toBe(JSON.stringify(answer));
		expect(runDetail(done).structured_output).toEqual(answer);
		expect(done.num_turns).toBe(26);
		expect(done.cost_usd).toBe(1.78);
		expect(done.duration_ms).toBe(500_000);
		expect(readFileSync(runMirrorPath(run.id)).equals(big)).toBe(true);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a backlog that stops draining fails the run rather than holding the slot or passing as done', async () => {
		const head = big.subarray(0, 1024);
		const stalled = pollReply({ exit: '0', alive: '0', size: big.length });
		fakeDocker([
			pollReply({ exit: '0', alive: '0', stream: head, size: big.length }),
			...Array(5).fill(stalled)
		]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);

		for (let i = 0; i < 5; i++) expect((await pollRunNow(run.id))?.status).toBe('running');
		const short = await pollRunNow(run.id);
		expect(short?.status).toBe('error');
		expect(short?.is_error).toBe(1);
		expect(short?.error).toBe(`run output incomplete: mirrored 1024 of ${big.length} bytes`);
		expect(short?.session_id).toBe('sess-big');
		expect(openRunFor(inst.id)).toBeNull();
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a stop drains the whole backlog, so the result claude flushed still reaches the row', async () => {
		fakeDocker(exitedWith(big, '130'));
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id);

		const stopped = await stopRun(run.id);
		expect(stopped.status).toBe('cancelled');
		expect(stopped.result).toBe(JSON.stringify(answer));
		expect(runDetail(stopped).structured_output).toEqual(answer);
		expect(stopped.cost_usd).toBe(1.78);
		expect(readFileSync(runMirrorPath(run.id)).equals(big)).toBe(true);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a stop racing the pass that fetches the last chunk still folds it', async () => {
		const tail = big.subarray(big.length - 1024);
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		let polls = 0;
		fakeDocker(async () => {
			// The in-flight pass brings the end of the stream home; the drain behind it finds nothing new.
			if (++polls > 1) return pollReply({ exit: '0', alive: '0', size: tail.length });
			await held;
			return pollReply({ exit: '0', alive: '0', stream: tail, size: tail.length });
		});
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id); // launches

		const pass = pollRunNow(run.id);
		const stopping = stopRun(run.id);
		release();
		await pass;
		const stopped = await stopping;
		expect(stopped.status).toBe('cancelled');
		expect(stopped.result).toBe(JSON.stringify(answer));
		expect(stopped.cost_usd).toBe(1.78);
		rmSync(runMirrorPath(run.id), { force: true });
	});
});

describe('a run that answered while its background work kept claude up', () => {
	// What `claude -p` streams when Claude answers with a dev server it started still running: the
	// result lands, then nothing, while the process waits on the server for up to its time limit.
	const answer = { summary: 'dev server started on 18080' };
	const answered =
		line({ type: 'system', subtype: 'init', session_id: 'sess-bg' }) +
		line({
			type: 'assistant',
			message: {
				content: [
					{
						type: 'tool_use',
						name: 'Bash',
						input: { command: 'python3 -m http.server 18080', run_in_background: true }
					}
				]
			}
		}) +
		line({
			type: 'system',
			subtype: 'background_tasks_changed',
			tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'dev server' }]
		}) +
		line({
			type: 'assistant',
			message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] }
		}) +
		line({
			type: 'result',
			subtype: 'success',
			is_error: false,
			terminal_reason: 'completed',
			result: JSON.stringify(answer),
			structured_output: answer,
			num_turns: 10,
			total_cost_usd: 0.3,
			duration_ms: 9000
		});

	/** The mirror's mtime is how long the run has been silent. */
	function silentFor(runId: string, ms: number) {
		const at = (Date.now() - ms) / 1000;
		utimesSync(runMirrorPath(runId), at, at);
	}

	test('settles as done with its answer once it has sat silent long enough', async () => {
		const calls = fakeDocker([pollReply({ stream: answered }), pollReply({}), pollReply({})]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'start the dev server', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id); // launches
		await pollRunNow(run.id); // the result arrives; claude stays up

		// Answering is not finishing: a task notification can still start another turn.
		expect((await pollRunNow(run.id))?.status).toBe('running');
		expect(calls.map(scriptOf).some((s) => s.includes('kill -INT'))).toBe(false);

		silentFor(run.id, 11 * 60_000);
		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('done');
		expect(done?.is_error).toBe(0);
		expect(done?.error).toBeNull();
		expect(done?.exit_code).toBeNull();
		expect(runDetail(done!).structured_output).toEqual(answer);
		expect(done?.result).toBe(JSON.stringify(answer));
		expect(done?.num_turns).toBe(10);
		expect(done?.finished_at).not.toBeNull();
		expect(openRunFor(inst.id)).toBeNull();
		// The process holding the background work is put down, not left beside the next run.
		expect(calls.map(scriptOf).some((s) => s.includes('kill -INT'))).toBe(true);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('waits out a turn that follows the answer, and reports the final one', async () => {
		// The background work finished and Claude answered again; that second answer is the run's.
		const revised = { summary: 'dev server started; checks pass' };
		const followUp =
			line({ type: 'system', subtype: 'task_notification', status: 'completed' }) +
			line({
				type: 'assistant',
				message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: revised }] }
			});
		fakeDocker([
			pollReply({ stream: answered + followUp }),
			pollReply({}),
			pollReply({
				exit: '0',
				alive: '0',
				stream: line({
					type: 'result',
					subtype: 'success',
					is_error: false,
					result: JSON.stringify(revised),
					structured_output: revised,
					num_turns: 12
				})
			})
		]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id);
		await pollRunNow(run.id);

		silentFor(run.id, 11 * 60_000);
		expect((await pollRunNow(run.id))?.status).toBe('running');

		const done = await pollRunNow(run.id);
		expect(done?.status).toBe('done');
		expect(done?.exit_code).toBe(0);
		expect(runDetail(done!).structured_output).toEqual(revised);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a stop keeps the answer it had already delivered', async () => {
		fakeDocker([pollReply({ stream: answered })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id);
		await pollRunNow(run.id);

		const stopped = await stopRun(run.id);
		expect(stopped.status).toBe('cancelled');
		expect(stopped.error).toBe('cancelled by the caller');
		expect(stopped.result).toBe(JSON.stringify(answer));
		expect(runDetail(stopped).structured_output).toEqual(answer);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a sandbox that stops answering keeps the answer the run already gave', async () => {
		fakeDocker([pollReply({ stream: answered })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}' });
		await pollRunNow(run.id);
		await pollRunNow(run.id);

		// What every exec gets once the container has been stopped out from under the run.
		g.__codebayDocker = Promise.resolve({
			getContainer: () => ({
				exec: async () => {
					throw new Error('container is not running');
				}
			})
		});
		for (let i = 0; i < 5; i++) await pollRunNow(run.id);
		const lost = getRun(run.id);
		expect(lost?.status).toBe('error');
		expect(lost?.error).toContain('lost contact');
		expect(runDetail(lost!).structured_output).toEqual(answer);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('a timeout keeps the answer, and the pass that times it out still returns', async () => {
		const calls = fakeDocker([
			pollReply({ stream: answered }),
			pollReply({}),
			pollReply({ exit: '130', alive: '0' })
		]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go', { jsonSchema: '{"type":"object"}', timeoutMs: 60_000 });
		await pollRunNow(run.id);
		await pollRunNow(run.id);
		updateRun(run.id, { started_at: Date.now() - 2 * 60_000 });

		// The stop's drain waits for this pass to end, so awaiting the stop inside it never returned.
		const timedOut = await pollRunNow(run.id);
		expect(timedOut?.status).toBe('error');
		expect(timedOut?.error).toBe('timed out after 1 minutes');
		expect(runDetail(timedOut!).structured_output).toEqual(answer);
		expect(calls.map(scriptOf).some((s) => s.includes('kill -INT'))).toBe(true);
		rmSync(runMirrorPath(run.id), { force: true });
	});
});

describe('stopRun', () => {
	test('signals the process group and marks the run cancelled', async () => {
		const calls = fakeDocker();
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);

		const stopped = await stopRun(run.id);
		expect(stopped.status).toBe('cancelled');
		expect(openRunFor(inst.id)).toBeNull();

		const kill = calls.map(scriptOf).find((s) => s.includes('kill -INT'))!;
		expect(kill).toContain('kill -INT -- "-$pg"');
		// Guarding the pgid matters: `kill -- -0` would signal every process the user owns, and a
		// stale pgid file must never signal a reused pid.
		expect(kill).toContain('/proc/$pg/cmdline');
		expect(kill).toContain('[ "$alive" = 1 ] && [ "$pg" -gt 1 ] || exit 0');
	});

	test('tails once more after the signal, so the result claude flushes on SIGINT reaches the row', async () => {
		const result = line({
			type: 'result',
			subtype: 'success',
			result: 'Stopped cleanly.',
			session_id: 'sess-int',
			num_turns: 2
		});
		// The only poll-shaped exec is the drain after SIGINT: pollRunNow below joins the launch pass.
		const calls = fakeDocker([pollReply({ exit: '130', alive: '0', stream: result })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);

		const stopped = await stopRun(run.id);
		expect(stopped.status).toBe('cancelled');
		expect(stopped.result).toBe('Stopped cleanly.');
		expect(stopped.session_id).toBe('sess-int');
		expect(readFileSync(runMirrorPath(run.id), 'utf8')).toBe(result);

		const scripts = calls.map(scriptOf);
		const drain = scripts.findLast((s) => s.includes('__CODEBAY_RUNSTATE__'))!;
		// The tail has to wait for the exit file, or it races claude's own flush and reads nothing.
		expect(drain).toContain('while [ ! -f "$d/exit" ]');
		expect(scripts.indexOf(drain)).toBeGreaterThan(
			scripts.findIndex((s) => s.includes('kill -INT'))
		);
		rmSync(runMirrorPath(run.id), { force: true });
	});

	test('is a no-op on a run that already finished', async () => {
		fakeDocker([pollReply({ exit: '0', alive: '0' })]);
		const inst = seed();
		created.push(inst.id);
		const run = startRun(inst, 'go');
		await pollRunNow(run.id);
		await pollRunNow(run.id);
		expect(getRun(run.id)?.status).toBe('done');
		expect((await stopRun(run.id)).status).toBe('done');
		rmSync(runMirrorPath(run.id), { force: true });
	});
});

test('run mirrors live in the shared logs dir, so they outlive the sandbox', () => {
	expect(runMirrorPath('abc')).toBe(join(LOGS_DIR, 'run-abc.jsonl'));
});

// The check reads /proc, which only a Linux container (or host) has.
describe.skipIf(process.platform !== 'linux')('clearing a stale agent-run marker', () => {
	let home: string;
	const marker = () => join(home, '.codebay-agent-active');

	beforeEach(() => {
		home = join(DATA_DIR, `marker-${crypto.randomUUID()}`);
		mkdirSync(join(home, '.codebay', 'runs', 'r1'), { recursive: true });
		writeFileSync(join(home, '.codebay', 'runs', 'r1', 'run.sh'), 'sleep 30\n');
		writeFileSync(marker(), '');
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	/** The home lookup resolves the real user's home, so point it at the fixture instead. */
	function clear(): void {
		const script = CLEAR_STALE_RUN_MARKER.replace(HOME_PRELUDE, 'h="$HOME"; ');
		expect(script).not.toContain('eval echo');
		Bun.spawnSync(['bash', '-c', script], { env: { HOME: home, PATH: process.env.PATH } });
	}

	function writePgid(pid: number): void {
		writeFileSync(join(home, '.codebay', 'runs', 'r1', 'pgid'), String(pid));
	}

	// A relaunch can't tell a restart from a fresh monitor (a manager restart, an inspect blip) whose
	// probe merely failed, so the marker itself has to know whether its run survived.
	test('keeps the marker while the run that owns it is alive', () => {
		const run = Bun.spawn(['bash', join(home, '.codebay', 'runs', 'r1', 'run.sh')]);
		try {
			writePgid(run.pid);
			clear();
			expect(existsSync(marker())).toBe(true);
		} finally {
			run.kill();
		}
	});

	test('clears it once that run is gone, even when its pid now belongs to something else', () => {
		const other = Bun.spawn(['sleep', '30']);
		try {
			writePgid(other.pid);
			clear();
			expect(existsSync(marker())).toBe(false);
		} finally {
			other.kill();
		}
	});

	test('clears it when no run ever recorded a pgid', () => {
		clear();
		expect(existsSync(marker())).toBe(false);
	});
});
