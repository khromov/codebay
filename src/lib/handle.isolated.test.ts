import { describe, expect, test } from 'bun:test';
import type { MochiEvent, MochiResolveFn } from 'mochi-framework';
import { appHandle } from './handle.server.ts';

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
