import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { HOME_PRELUDE, shellSingleQuote } from '../lib/container-files.server.ts';
import { setOption, type InstanceRow } from '../lib/db.server.ts';
import type { ContainerTarget, Injection } from '../lib/injections.server.ts';
import { claudeCodeCredentials } from './claude-code-credentials.ts';
import { claudeCodeCustom } from './claude-code-custom.ts';
import { claudeTrust } from './claude-trust.ts';

/** The host shell stands in for the container, which Windows can't provide. */
const POSIX_SHELL_ONLY = process.platform === 'win32';

const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

/** Runs every exec through the host shell, with `home` standing in for the remote user's home. */
function hostShellDocker(home: string): string[] {
	const users: string[] = [];
	const container = {
		exec: async (cfg: { Cmd: string[]; User: string; Env?: string[] }) => {
			users.push(cfg.User);
			const [, , script, ...args] = cfg.Cmd;
			const env: Record<string, string | undefined> = {
				...process.env,
				HOME: home,
				CLAUDE_CONFIG_DIR: undefined
			};
			for (const kv of cfg.Env ?? []) {
				const at = kv.indexOf('=');
				env[kv.slice(0, at)] = kv.slice(at + 1);
			}
			// `~$(id -un)` resolves the real account's home, so the stub pins `$h` to the temp one.
			const pinned = script!.replaceAll(HOME_PRELUDE, `h=${shellSingleQuote(home)}; `);
			if (pinned.includes('id -un')) throw new Error('script resolves home outside the stub');
			const res = Bun.spawnSync(['bash', '-c', pinned, ...args], { env });
			return {
				start: async () => {
					const s = new PassThrough();
					queueMicrotask(() => s.end(res.stdout));
					return s;
				},
				modem: {
					demuxStream: (s: PassThrough, out: NodeJS.WritableStream, err: NodeJS.WritableStream) => {
						err.write(res.stderr);
						s.on('data', (c) => out.write(c));
						s.resume();
					}
				},
				inspect: async () => ({ ExitCode: res.exitCode })
			};
		}
	};
	g.__codebayDocker = Promise.resolve({ getContainer: () => container });
	return users;
}

function targetFor(): ContainerTarget {
	return {
		containerId: 'c',
		remoteUser: 'node',
		instance: { id: 'mode-inst', remote_workspace_folder: '/workspaces/proj' } as InstanceRow
	};
}

async function applyOk(injection: Injection): Promise<void> {
	const logs: string[] = [];
	await injection.apply(targetFor(), (m) => logs.push(m));
	expect(logs.join('')).not.toContain('⚠');
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(POSIX_SHELL_ONLY)('Claude account files stay owner-only', () => {
	let home: string;
	let users: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), 'codebay-home-'));
		users = hostShellDocker(home);
		setOption('manual_tokens_enabled', '1');
		setOption('manual_claude_code_token', 'test-token');
		setOption('custom_endpoint_enabled', '1');
		setOption('custom_endpoint_base_url', 'https://llm.example.test');
		setOption('custom_endpoint_token', 'test-token');
	});
	afterEach(() => {
		g.__codebayDocker = undefined;
		rmSync(home, { recursive: true, force: true });
		setOption('manual_tokens_enabled', '0');
		setOption('manual_claude_code_token', '');
		setOption('custom_endpoint_enabled', '0');
		setOption('custom_endpoint_base_url', '');
		setOption('custom_endpoint_token', '');
	});

	test.each([
		{ injection: claudeCodeCredentials, files: ['.claude.json', '.claude/.credentials.json'] },
		{ injection: claudeCodeCustom, files: ['.claude.json', '.codebay-claude-env'] },
		{ injection: claudeTrust, files: ['.claude.json'] }
	])(
		'$injection.id writes its account files 0600, as the remote user',
		async ({ injection, files }) => {
			await applyOk(injection);
			expect(files.map((rel) => [rel, modeOf(join(home, rel))])).toEqual(
				files.map((rel) => [rel, 0o600])
			);
			expect(new Set(users)).toEqual(new Set(['node']));
		}
	);

	test('a boot tightens the 0644 ~/.claude.json an older Codebay left, keeping its content', async () => {
		const file = join(home, '.claude.json');
		writeFileSync(file, JSON.stringify({ userID: 'u' }));
		chmodSync(file, 0o644);
		await applyOk(claudeTrust);
		expect(modeOf(file)).toBe(0o600);
		expect(JSON.parse(await Bun.file(file).text()).userID).toBe('u');
	});
});
