import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import type { MochiApiConfig, MochiApiEvent } from 'mochi-framework';
import { deleteInstanceRow, insertInstance } from './db.server.ts';
import { PROXY_PREFIX, proxyPathFor, proxyRoutes } from './proxy.server.ts';

const ID = 'proxy-inst-1';

// Stands in for whatever the container serves on code-server's port, headers included.
let upstream: Server<undefined>;
beforeAll(() => {
	upstream = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch: (req) =>
			new URL(req.url).pathname === '/sw.js'
				? new Response('self.onfetch = () => {};', {
						headers: { 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/' }
					})
				: new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } })
	});
	insertInstance({
		id: ID,
		name: ID,
		source_path: '/src',
		workspace_path: '/tmp/proxy-inst-1',
		host_port: upstream.port!,
		container_id: 'container-proxy',
		remote_workspace_folder: '/workspaces/proj',
		status: 'running',
		error: null,
		created_at: Date.now(),
		bridge_token: 'tok',
		remote_user: 'node',
		image_source: 'local',
		avatar: null,
		mode: 'ide',
		terminal_split: 0,
		config_migrated: 1
	});
});

// The DB is shared across test files, so the row must not outlive this one.
afterAll(() => {
	deleteInstanceRow(ID);
	upstream.stop(true);
});

async function proxied(rest: string): Promise<Response> {
	const request = new Request(`http://codebay.test${PROXY_PREFIX}/${ID}${rest}`);
	const event = {
		request,
		url: new URL(request.url),
		params: { id: ID },
		method: 'GET',
		locals: {},
		server: undefined as never
	} as unknown as MochiApiEvent;
	const route = proxyRoutes[`${PROXY_PREFIX}/:id/*`] as MochiApiConfig;
	return route.handler(event);
}

describe('proxied responses', () => {
	test("a container's service worker can't claim scope beyond its own instance", async () => {
		const res = await proxied('/sw.js');
		expect(res.status).toBe(200);
		expect(res.headers.get('service-worker-allowed')).toBe(proxyPathFor(ID));
	});

	test('responses that never widened service-worker scope are left alone', async () => {
		const res = await proxied('/');
		expect(res.status).toBe(200);
		expect(res.headers.has('service-worker-allowed')).toBe(false);
	});
});
