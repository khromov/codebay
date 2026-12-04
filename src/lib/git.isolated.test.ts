import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'codebay-git-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/**
 * Drives `cloneRepo` in a child Bun, because `spawnCapture` spawns `gh` without an `env` and Bun
 * then resolves it against the startup PATH, which a test can't change in-process.
 */
function cloneHeaders(urls: string[]): { headers: Map<string, string>; log: string } {
	const bin = join(root, 'bin');
	const out = join(root, 'git-calls.log');
	mkdirSync(bin, { recursive: true });
	rmSync(out, { force: true });
	// Answers for any hostname, as the real `gh` does whenever GH_ENTERPRISE_TOKEN is exported.
	writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "tok-$4"\n');
	writeFileSync(
		join(bin, 'git'),
		'#!/bin/sh\nprintf \'%s|%s\\n\' "$*" "$GIT_CONFIG_VALUE_0" >> "$GIT_CALLS"\nexit 1\n'
	);
	chmodSync(join(bin, 'gh'), 0o755);
	chmodSync(join(bin, 'git'), 0o755);
	const ghConfig = join(root, 'gh');
	mkdirSync(ghConfig, { recursive: true });
	writeFileSync(join(ghConfig, 'hosts.yml'), 'ghe.corp.example:\n    git_protocol: https\n');

	const mod = resolve(import.meta.dir, 'git.server.ts');
	const script =
		`const { cloneRepo } = await import(${JSON.stringify(mod)});` +
		`for (const url of JSON.parse(process.env.URLS)) await cloneRepo(url, ${JSON.stringify(join(root, 'dest'))}, (c) => process.stdout.write(c)).catch(() => {});`;
	const res = Bun.spawnSync([process.execPath, '-e', script], {
		cwd: root,
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			GH_CONFIG_DIR: ghConfig,
			GH_HOST: 'ghe-env.example',
			DATA_DIR: join(root, 'data'),
			CODEBAY_GITHUB_TOKEN: '',
			GIT_CALLS: out,
			URLS: JSON.stringify(urls)
		}
	});
	expect(res.exitCode).toBe(0);
	const headers = new Map<string, string>();
	for (const line of readFileSync(out, 'utf8').trim().split('\n')) {
		const [args, header] = line.split('|');
		const url = args!.split(' ').find((a) => a.startsWith('https://'));
		headers.set(url!, header ?? '');
	}
	return { headers, log: res.stdout.toString() };
}

const basic = (token: string) =>
	`Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;

describe.skipIf(process.platform === 'win32')('cloneRepo credentials', () => {
	test('a credential goes only to github.com, a host gh is logged into, or GH_HOST', () => {
		const { headers, log } = cloneHeaders([
			'https://github.com/o/r',
			'https://ghe.corp.example/o/r',
			'https://ghe-env.example/o/r',
			'https://unconfigured.example/o/r'
		]);
		expect(headers.get('https://github.com/o/r.git')).toBe(basic('tok-github.com'));
		expect(headers.get('https://ghe.corp.example/o/r.git')).toBe(basic('tok-ghe.corp.example'));
		expect(headers.get('https://ghe-env.example/o/r.git')).toBe(basic('tok-ghe-env.example'));
		expect(headers.get('https://unconfigured.example/o/r.git')).toBe('');
		expect(log).toContain('No GitHub credential for unconfigured.example; cloning unauthenticated');
	});
});
