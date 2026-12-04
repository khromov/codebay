import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'codebay-bind-guard-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function freePort(): number {
	const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
	const { port } = probe;
	probe.stop(true);
	return port!;
}

type Outcome = { kind: 'exited'; code: number; stderr: string } | { kind: 'listening' };

async function boot(env: Record<string, string>): Promise<Outcome> {
	const base: Record<string, string | undefined> = { ...process.env };
	// The developer's own shell must not decide the outcome.
	delete base.BASIC_AUTH_PASSWORD;
	delete base.CODEBAY_ALLOW_INSECURE_BIND;
	delete base.MODE;
	const proc = Bun.spawn([process.execPath, 'src/index.ts'], {
		cwd: join(import.meta.dir, '..'),
		env: {
			...base,
			DATA_DIR: mkdtempSync(join(scratch, 'data-')),
			PORT: String(freePort()),
			DISABLE_OPEN_BROWSER: '1',
			...env
		},
		stdout: 'pipe',
		stderr: 'pipe'
	});
	const stderr = new Response(proc.stderr).text();
	const listening = (async () => {
		let out = '';
		for await (const chunk of proc.stdout) {
			out += new TextDecoder().decode(chunk);
			if (out.includes('server running')) return true;
		}
		return false;
	})();
	const outcome = await Promise.race([
		proc.exited.then(async (code): Promise<Outcome> => ({
			kind: 'exited',
			code,
			stderr: await stderr
		})),
		listening.then((up): Outcome | Promise<never> =>
			up ? { kind: 'listening' } : new Promise(() => {})
		)
	]);
	proc.kill();
	await proc.exited;
	return outcome;
}

describe('bind guard', () => {
	test('refuses to serve a non-loopback bind with no password', async () => {
		const outcome = await boot({ HOST: '0.0.0.0' });
		expect(outcome.kind).toBe('exited');
		if (outcome.kind !== 'exited') return;
		expect(outcome.code).toBe(1);
		expect(outcome.stderr).toContain('Refusing to bind to 0.0.0.0');
	}, 30_000);

	test('serves a non-loopback bind once a password is set', async () => {
		expect(await boot({ HOST: '0.0.0.0', BASIC_AUTH_PASSWORD: 'correct horse' })).toEqual({
			kind: 'listening'
		});
	}, 30_000);

	test('serves a deliberately insecure bind behind the explicit opt-out', async () => {
		expect(await boot({ HOST: '0.0.0.0', CODEBAY_ALLOW_INSECURE_BIND: '1' })).toEqual({
			kind: 'listening'
		});
	}, 30_000);

	test('still serves the loopback default with no password', async () => {
		expect(await boot({ HOST: '127.0.0.1' })).toEqual({ kind: 'listening' });
	}, 30_000);
});
