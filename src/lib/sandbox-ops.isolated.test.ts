import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { setOption } from './db.server.ts';
import {
	OUTPUT_CAP,
	PR_ATTRIBUTION,
	PR_ATTRIBUTION_KEY,
	WRITE_FILE_MAX_BYTES,
	execCommand,
	gitDiff,
	gitPush,
	readWorkspaceFile,
	withAttribution,
	writeWorkspaceFile
} from './sandbox-ops.server.ts';
import type { InstanceRow } from './db.server.ts';
import { AGENT_RUN_MARKER, launchClaude } from './devcontainer.server.ts';

afterEach(() => setOption(PR_ATTRIBUTION_KEY, '0'));

describe('writeWorkspaceFile', () => {
	test('refuses content the exec carrier cannot hold, naming the limit', async () => {
		const row = {
			container_id: 'c',
			remote_user: 'node',
			remote_workspace_folder: '/workspaces/proj'
		} as InstanceRow;
		const content = 'x'.repeat(WRITE_FILE_MAX_BYTES + 1);
		await expect(writeWorkspaceFile(row, 'big.txt', content)).rejects.toThrow(
			new RegExp(`at most ${WRITE_FILE_MAX_BYTES}`)
		);
	});
});

const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

/**
 * A dockerode stand-in that runs each exec's real script in a local bash, counting the stdout bytes
 * that reach the host — so the bound under test is the script's own, not the stub's. `profile`
 * runs first, the way `bash -lc` sources the container's login profile.
 */
function localContainer(profile = ''): { received: () => number } {
	let received = 0;
	g.__codebayDocker = Promise.resolve({
		getContainer: () => ({
			exec: async ({ Cmd, Env }: { Cmd: string[]; Env?: string[] }) => {
				const env = Object.fromEntries(
					(Env ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)])
				);
				// `-c`, not the real `-lc`, so the host's own login profile stays out of the output.
				const child = Bun.spawn(['bash', '-c', profile + Cmd[2], ...Cmd.slice(3)], {
					env: { ...process.env, ...env },
					stdout: 'pipe',
					stderr: 'pipe'
				});
				const pipe = (s: ReadableStream<Uint8Array>) =>
					Readable.fromWeb(s as unknown as WebReadableStream<Uint8Array>);
				return {
					start: async () => pipe(child.stdout),
					modem: {
						demuxStream: (s: Readable, out: NodeJS.WritableStream, err: NodeJS.WritableStream) => {
							s.on('data', (c: Buffer) => {
								received += c.length;
								out.write(c);
							});
							pipe(child.stderr).pipe(err);
						}
					},
					inspect: async () => ({ ExitCode: await child.exited })
				};
			}
		})
	});
	return { received: () => received };
}

describe('output bounds', () => {
	let ws: string;
	afterEach(() => {
		g.__codebayDocker = undefined;
		if (ws) rmSync(ws, { recursive: true, force: true });
	});

	function sandbox(): InstanceRow {
		ws = mkdtempSync(join(tmpdir(), 'codebay-ops-'));
		return { container_id: 'c', remote_user: null, remote_workspace_folder: ws } as InstanceRow;
	}

	/** Far under what 20 MB of output would put on the wire unbounded (~27 MB of base64). */
	const WIRE_BOUND = 3_000_000;

	test('exec_command cuts runaway output inside the container and still flags it', async () => {
		const row = sandbox();
		const container = localContainer();
		const res = await execCommand(row, 'head -c 20000000 /dev/zero | tr "\\0" a; echo oops >&2');
		expect(container.received()).toBeLessThan(WIRE_BOUND);
		expect(res.exitCode).toBe(0);
		expect(res.truncated).toBe(true);
		expect(res.stdout.startsWith('a'.repeat(OUTPUT_CAP))).toBe(true);
		expect(res.stderr).toBe('oops\n');
	});

	test('exec_command keeps a full OUTPUT_CAP of multi-byte characters', async () => {
		const container = localContainer();
		// 3-byte characters, so the source cut has to leave room for more than OUTPUT_CAP bytes.
		const res = await execCommand(sandbox(), `yes € | tr -d "\\n" | head -c 3000000`);
		expect(container.received()).toBeLessThan(WIRE_BOUND);
		expect(res.truncated).toBe(true);
		expect(res.stdout.startsWith('€'.repeat(OUTPUT_CAP))).toBe(true);
	});

	test('exec_command passes small output through untouched', async () => {
		localContainer();
		const res = await execCommand(sandbox(), 'printf hello');
		expect(res).toMatchObject({ exitCode: 0, stdout: 'hello', truncated: false });
	});

	/** A fake frame, then more output than one exec may buffer, ahead of the real script. */
	const FLOOD = `printf '__CODEBAY_CMD__0\\n__CODEBAY_CMD_OUT__\\n'; head -c 9000000 /dev/zero | tr '\\0' Q; `;

	test('exec_command reports a flooded exec as truncated instead of parsing the cut-off frame', async () => {
		localContainer(FLOOD);
		const res = await execCommand(sandbox(), 'echo real');
		expect(res).toMatchObject({ exitCode: -1, stdout: '', truncated: true });
		expect(res.stderr).toContain('truncated');
	});

	test('read_file refuses a flooded exec, naming the truncation', async () => {
		const row = sandbox();
		writeFileSync(join(ws, 'small.txt'), 'tiny\n');
		localContainer(FLOOD);
		await expect(readWorkspaceFile(row, 'small.txt')).rejects.toThrow(/truncated/);
	});

	/** A sandbox that's a git repo with one commit, plus a working-tree change to commit. */
	function gitSandbox(): InstanceRow {
		const row = sandbox();
		const git = (...args: string[]) =>
			Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: ws });
		git('init', '-q');
		writeFileSync(join(ws, 'a.txt'), 'one\n');
		git('add', '-A');
		git('commit', '-qm', 'init');
		writeFileSync(join(ws, 'a.txt'), 'two\n');
		return row;
	}

	/** FLOOD, but only for the exec whose command mentions `git status`. */
	const FLOOD_STATUS = `case "$__CODEBAY_EXEC_STDIN" in *"git status"*) ${FLOOD};; esac; `;

	test('get_diff fails on a truncated status rather than reporting an empty one', async () => {
		const row = gitSandbox();
		localContainer(FLOOD_STATUS);
		await expect(gitDiff(row)).rejects.toThrow(/truncated/);
	});

	test('git_push fails on a truncated status rather than pushing without the commit', async () => {
		const row = gitSandbox();
		localContainer(FLOOD_STATUS);
		await expect(gitPush(row, { commitMessage: 'wip' })).rejects.toThrow(/truncated/);
	});

	test('read_file reads only what it can return', async () => {
		const row = sandbox();
		writeFileSync(join(ws, 'big.txt'), Buffer.alloc(20_000_000, 0x62));
		writeFileSync(join(ws, 'small.txt'), 'tiny\n');
		const container = localContainer();
		const text = await readWorkspaceFile(row, 'big.txt');
		expect(container.received()).toBeLessThan(WIRE_BOUND);
		expect(text.startsWith('b'.repeat(OUTPUT_CAP))).toBe(true);
		expect(text.endsWith('output truncated')).toBe(true);
		expect(await readWorkspaceFile(row, 'small.txt')).toBe('tiny\n');
	});
});

describe('pull-request attribution', () => {
	test('is off by default, so a PR body passes through untouched', () => {
		setOption(PR_ATTRIBUTION_KEY, '0');
		expect(withAttribution('Fixes the thing.')).toBe('Fixes the thing.');
	});

	test('appends the footer once enabled', () => {
		setOption(PR_ATTRIBUTION_KEY, '1');
		const body = withAttribution('Fixes the thing.');
		expect(body).toContain('Fixes the thing.');
		expect(body).toContain(PR_ATTRIBUTION);
		expect(body).toContain('\n---\n');
	});

	test('does not double up when the caller already wrote the footer', () => {
		setOption(PR_ATTRIBUTION_KEY, '1');
		const once = withAttribution('Body.');
		expect(withAttribution(once)).toBe(once);
	});

	test('handles an empty body', () => {
		setOption(PR_ATTRIBUTION_KEY, '1');
		expect(withAttribution('').trim().startsWith('---')).toBe(true);
	});
});

describe('the shared Claude auto-launch fragment', () => {
	// Spliced into both the IDE folderOpen task and the ttyd launcher, so guarding it here covers
	// every path that would otherwise start a second Claude beside a running agent.
	const script = launchClaude('default');

	test('checks the agent-run marker before launching anything', () => {
		expect(script).toContain(AGENT_RUN_MARKER);
		// The guard has to come first, or it would launch and then notice.
		expect(script.indexOf(AGENT_RUN_MARKER)).toBeLessThan(script.indexOf('claude '));
	});

	test('still launches Claude on the else branch', () => {
		expect(script).toContain('claude --dangerously-skip-permissions');
		expect(script).toContain('else');
	});

	test('carries no single quotes — it is spliced into single-quoted tmux commands', () => {
		expect(script).not.toContain("'");
	});
});
