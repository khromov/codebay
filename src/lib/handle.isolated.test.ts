import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MochiEvent, MochiResolveFn } from 'mochi-framework';
import { parseFrameAncestors } from './config.server.ts';
import { appHandle, createFrameGuard } from './handle.server.ts';

const HOST = 'codebay.test';

// `appHandle` is exactly what src/index.ts serves, so these pin the production wiring and its order.
async function run(path: string, init: RequestInit = {}): Promise<Response> {
	const request = new Request(`http://${HOST}${path}`, {
		...init,
		headers: { host: HOST, ...init.headers }
	});
	const resolve: MochiResolveFn = async () =>
		new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
	const event = {
		request,
		url: new URL(request.url),
		locals: {},
		kind: 'page',
		isWarmup: false,
		server: undefined as never
	} as MochiEvent;
	return appHandle({ event, resolve });
}

function framingRestricted(res: Response): boolean {
	return (
		(res.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'self'") &&
		res.headers.get('x-frame-options') === 'SAMEORIGIN'
	);
}

describe('appHandle', () => {
	test('a page that reaches its route refuses cross-origin framing', async () => {
		expect(framingRestricted(await run('/settings'))).toBe(true);
	});

	test("the gate's own rejection refuses cross-origin framing too", async () => {
		const res = await run('/api/instances', { method: 'POST' });
		expect(res.status).toBe(403);
		expect(framingRestricted(res)).toBe(true);
	});
});

// A proxied container may send its own X-Frame-Options, which must never outlive the guard's decision.
async function guarded(extra: readonly string[]): Promise<Response> {
	const request = new Request(`http://${HOST}/p/x/`);
	const event = { request, url: new URL(request.url), locals: {} } as unknown as MochiEvent;
	const resolve: MochiResolveFn = async () =>
		new Response('<html></html>', { headers: { 'X-Frame-Options': 'DENY' } });
	return createFrameGuard(extra)({ event, resolve });
}

describe('CODEBAY_FRAME_ANCESTORS', () => {
	test('unset keeps framing to Codebay itself, in both headers', async () => {
		const res = await guarded([]);
		expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
		expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
	});

	test('listed origins join the CSP, and X-Frame-Options is dropped so it cannot contradict it', async () => {
		const res = await guarded(['https://dash.example.com', 'vscode-webview:']);
		expect(res.headers.get('content-security-policy')).toBe(
			"frame-ancestors 'self' https://dash.example.com vscode-webview:"
		);
		expect(res.headers.has('x-frame-options')).toBe(false);
	});

	test('invalid entries never reach the header, and all-invalid falls back to the default', async () => {
		const some = await guarded(
			parseFrameAncestors('https://ok.example * https://x.example;script-src https:').sources
		);
		expect(some.headers.get('content-security-policy')).toBe(
			"frame-ancestors 'self' https://ok.example"
		);

		const none = await guarded(parseFrameAncestors('* https: dash.example.com').sources);
		expect(none.headers.get('content-security-policy')).toBe("frame-ancestors 'self'");
		expect(none.headers.get('x-frame-options')).toBe('SAMEORIGIN');
	});

	// The guard is built from the env once at import, so only a fresh process can show the real wiring.
	test('the env var reaches the production handle with its invalid entries dropped', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'codebay-frame-'));
		const script = `
			const { appHandle } = await import(${JSON.stringify(join(import.meta.dir, 'handle.server.ts'))});
			const request = new Request('http://${HOST}/');
			const event = { request, url: new URL(request.url), locals: {} };
			const res = await appHandle({ event, resolve: async () => new Response('') });
			console.log(JSON.stringify([res.headers.get('content-security-policy'), res.headers.get('x-frame-options')]));
		`;
		try {
			const proc = Bun.spawn([process.execPath, '-e', script], {
				env: {
					...process.env,
					DATA_DIR: dataDir,
					CODEBAY_FRAME_ANCESTORS: 'https://a.example * ws: https://b.example;script-src'
				},
				stdout: 'pipe',
				stderr: 'inherit'
			});
			const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			expect(code).toBe(0);
			expect(JSON.parse(out.trim().split('\n').at(-1)!)).toEqual([
				"frame-ancestors 'self' https://a.example",
				null
			]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
