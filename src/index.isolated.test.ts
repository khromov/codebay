import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi, sequence } from 'mochi-framework';
import * as config from './lib/config.server.ts';
import * as instances from './lib/instances.server.ts';
import * as health from './lib/health.server.ts';
import { basicAuth } from './lib/auth.server.ts';
import { deleteInstanceRow, insertInstance } from './lib/db.server.ts';
import { themeHandle } from './lib/theme.server.ts';
import { PROXY_PREFIX, proxyPathFor, proxyRoutes } from './lib/proxy.server.ts';

// Pinned like auth.isolated.test.ts does, so a developer's exported password can't skew the gate.
const realConfig = { ...config };
const realInstances = { ...instances };
const realHealth = { ...health };
function setPassword(password: string): void {
	mock.module('./lib/config.server.ts', () => ({ ...realConfig, BASIC_AUTH_PASSWORD: password }));
}

// Stands in for a proxied code-server document: text/html that themeHandle must not rewrite.
const proxyPath = `${PROXY_PREFIX}/test/page`;
const routes = {
	'/': Mochi.page('./src/__fixtures__/HelloWorld.svelte'),
	'/ide-bar': Mochi.page('./src/__fixtures__/IdeBarStrip.svelte'),
	[proxyPath]: Mochi.api(
		() =>
			new Response('<html lang="en">proxied</html>', {
				headers: { 'Content-Type': 'text/html' }
			})
	),
	...proxyRoutes
};

// Mochi.serve() is a process-wide singleton (see mochiConfig.ts), so every
// isolated test that needs a live server shares this one instance — including
// the themeHandle and proxy auth checks below, which is why `handle` mirrors src/index.ts.
describe('minimal app', () => {
	let server: Server<undefined>;
	let outDir: string;
	let base: string;

	beforeAll(async () => {
		setPassword('');
		outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-minimal-test-'));
		server = await Mochi.serve({
			port: 0,
			development: false,
			logger: { enabled: false },
			outDir,
			htmlShell: './src/shell.html',
			handle: sequence(basicAuth, themeHandle),
			routes
		});
		base = `http://localhost:${server.port}`;
	});

	afterAll(() => {
		server.stop(true);
		rmSync(outDir, { recursive: true, force: true });
		setPassword(realConfig.BASIC_AUTH_PASSWORD);
	});

	test('GET / renders Hello world', async () => {
		const res = await fetch(base);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('Hello Mochi!');
	});

	test('GET / renders auto theme (no data-theme attribute) with no theme cookie', async () => {
		const res = await fetch(base);
		expect(await res.text()).not.toContain('<html data-theme');
	});

	test('GET / renders data-theme="light" when the theme cookie is light', async () => {
		const res = await fetch(base, { headers: { Cookie: 'theme=light' } });
		expect(await res.text()).toContain('<html data-theme="light"');
	});

	test('GET / renders data-theme="dark" when the theme cookie is dark', async () => {
		const res = await fetch(base, { headers: { Cookie: 'theme=dark' } });
		expect(await res.text()).toContain('<html data-theme="dark"');
	});

	test('leaves proxied code-server HTML untouched even with a theme cookie', async () => {
		const res = await fetch(`${base}${proxyPath}`, { headers: { Cookie: 'theme=dark' } });
		expect(await res.text()).not.toContain('data-theme');
	});

	// A tablist may only own tabs, so the stop buttons beside them need a plain nav instead.
	test('IDE tab strip renders a nav of buttons, every stop button in the Tab order', async () => {
		const html = await (await fetch(`${base}/ide-bar`)).text();
		expect(html).toContain('<nav class="tabs');
		expect(html).not.toMatch(/role="tab(list)?"/);
		expect(html).not.toContain('tabindex="-1"');
		expect(html).toMatch(/aria-current="page"[^>]*title="beta"/);
		expect(html.match(/aria-label="Stop (alpha|beta)"/g)).toHaveLength(2);
	});

	describe('instance proxy with a password set', () => {
		const PASSWORD = 'hunter2';
		const AUTH = `Basic ${btoa(`admin:${PASSWORD}`)}`;
		// A real UUID, so `restOf`'s prefix slicing sees the same lengths it does in production.
		const id = crypto.randomUUID();
		const prefix = proxyPathFor(id);
		const upstreamHits: string[] = [];
		let upstreamSockets = 0;
		let upstream: Server<undefined>;

		/** `fetch` normalises dot segments before sending, so a raw socket is the only way to send one. */
		function rawStatus(rawPath: string, headers: Record<string, string> = {}): Promise<number> {
			const lines = [`GET ${rawPath} HTTP/1.1`, `Host: localhost:${server.port}`];
			for (const [k, v] of Object.entries({ Connection: 'close', ...headers })) {
				lines.push(`${k}: ${v}`);
			}
			return new Promise((resolve, reject) => {
				let buf = '';
				const socket = connect(server.port!, '127.0.0.1', () => {
					socket.write(`${lines.join('\r\n')}\r\n\r\n`);
				});
				socket.on('data', (chunk) => {
					buf += chunk.toString('latin1');
					if (!buf.includes('\r\n')) return;
					socket.destroy();
					resolve(Number(buf.split(' ')[1]));
				});
				socket.on('error', reject);
				socket.on('close', () => reject(new Error(`no status line for ${rawPath}`)));
			});
		}

		const WS_UPGRADE = {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': btoa('0123456789abcdef')
		};

		beforeAll(() => {
			upstream = Bun.serve({
				port: 0,
				hostname: '127.0.0.1',
				fetch(req, srv) {
					const url = new URL(req.url);
					upstreamHits.push(url.pathname + url.search);
					if (srv.upgrade(req, { data: undefined })) return undefined;
					return new Response('upstream');
				},
				websocket: {
					open() {
						upstreamSockets++;
					},
					message() {}
				}
			});
			insertInstance({
				id,
				name: 'proxy-auth',
				source_path: '/src',
				workspace_path: '/tmp/proxy-auth',
				host_port: upstream.port!,
				container_id: 'container-proxy-auth',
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
			setPassword(PASSWORD);
		});

		beforeEach(() => {
			upstreamHits.length = 0;
			upstreamSockets = 0;
		});

		afterAll(() => {
			setPassword('');
			deleteInstanceRow(id);
			upstream.stop(true);
		});

		test('challenges a proxied request without credentials', async () => {
			expect(await rawStatus(`${prefix}static/app.js`)).toBe(401);
			expect(upstreamHits).toEqual([]);
		});

		const filler = 'a'.repeat(`${PROXY_PREFIX}/${id}`.length - '/api/bridge/'.length);
		const escapes = [
			'../../mcp',
			'../../mcp?folder=/workspaces/proj',
			'%2e%2e/%2e%2e/mcp',
			'.%2E/%2e./mcp',
			'..\\..\\mcp',
			`../../api/bridge/${filler}/x`,
			'%2e%2e/%2e%2e/api/bridge/attention'
		];

		for (const escape of escapes) {
			test(`rejects proxy paths whose normalised form leaves the instance prefix: ${escape}`, async () => {
				expect(await rawStatus(`${prefix}${escape}`)).toBe(400);
				expect(upstreamHits).toEqual([]);
			});

			test(`rejects proxy WebSocket upgrades whose normalised path leaves the instance prefix: ${escape}`, async () => {
				expect(await rawStatus(`${prefix}${escape}`, WS_UPGRADE)).toBe(400);
				expect(upstreamHits).toEqual([]);
				expect(upstreamSockets).toBe(0);
			});
		}

		test('proxies an authenticated asset request with its query string', async () => {
			const res = await fetch(`${base}${prefix}static/out/vs/code.js?v=1`, {
				headers: { Authorization: AUTH }
			});
			expect(res.status).toBe(200);
			expect(await res.text()).toBe('upstream');
			expect(upstreamHits.pop()).toBe('/static/out/vs/code.js?v=1');
		});

		test('still proxies dot segments that stay inside the instance prefix', async () => {
			expect(await rawStatus(`${prefix}static/../stable/x.js`, { Authorization: AUTH })).toBe(200);
			expect(upstreamHits.pop()).toBe('/stable/x.js');
		});

		test('relays an authenticated WebSocket upgrade', async () => {
			// The DOM typings shadow Bun's constructor overload, which is the one that takes `headers`.
			const BunWebSocket = WebSocket as unknown as new (
				url: string,
				options: Bun.WebSocketOptions
			) => WebSocket;
			const ws = new BunWebSocket(
				`ws://localhost:${server.port}${prefix}stable-abc?reconnection=false`,
				{ headers: { Authorization: AUTH } }
			);
			await new Promise<void>((resolve, reject) => {
				ws.onopen = () => resolve();
				ws.onerror = () => reject(new Error('proxied WebSocket failed to open'));
			});
			for (let i = 0; i < 50 && upstreamSockets === 0; i++) await Bun.sleep(10);
			ws.close();
			expect(upstreamSockets).toBe(1);
			expect(upstreamHits.pop()).toBe('/stable-abc?reconnection=false');
		});
	});
	describe('instance proxy to a surface that is down', () => {
		let kicked = 0;
		const watched = new Set<string>();
		const ids: string[] = [];
		let port = 0;

		function row(status: 'running' | 'stopped'): string {
			const id = crypto.randomUUID();
			ids.push(id);
			insertInstance({
				id,
				name: 'proxy-down',
				source_path: '/src',
				workspace_path: '/tmp/proxy-down',
				host_port: port,
				container_id: `container-${id}`,
				remote_workspace_folder: '/workspaces/proj',
				status,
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
			return id;
		}

		beforeAll(() => {
			const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
			port = closed.port;
			closed.stop(true);
			mock.module('./lib/instances.server.ts', () => ({
				...realInstances,
				triggerReconcile: () => {
					kicked++;
				}
			}));
			mock.module('./lib/health.server.ts', () => ({
				...realHealth,
				hasHealthMonitor: (id: string) => watched.has(id)
			}));
		});

		afterAll(() => {
			mock.module('./lib/instances.server.ts', () => realInstances);
			mock.module('./lib/health.server.ts', () => realHealth);
			for (const id of ids) deleteInstanceRow(id);
		});

		// Only a reconcile starts a health monitor, and only a monitor relaunches a surface that a
		// restart outside Codebay left down — so a direct `ide_url` visit has to ask for one.
		test('answers 503 and kicks a reconcile, at most once per gap', async () => {
			const id = row('running');
			const before = kicked;
			const res = await fetch(`${base}${proxyPathFor(id)}`);
			expect(res.status).toBe(503);
			expect(kicked).toBe(before + 1);
			expect((await fetch(`${base}${proxyPathFor(id)}`)).status).toBe(503);
			expect(kicked).toBe(before + 1);
		});

		// Stopped through Codebay, then `docker start`ed: the row still reads stopped until a reconcile.
		test('a stopped row kicks one too', async () => {
			const id = row('stopped');
			const before = kicked;
			const res = await fetch(`${base}${proxyPathFor(id)}`);
			expect(res.status).toBe(502);
			expect(kicked).toBe(before + 1);
		});

		// code-server's reconnect loop is often the only traffic a dead surface sees.
		test('a websocket the upstream refuses kicks one too', async () => {
			const id = row('running');
			const before = kicked;
			const ws = new WebSocket(`${base.replace('http', 'ws')}${proxyPathFor(id)}stable`);
			await new Promise((resolve) => ws.addEventListener('close', resolve));
			expect(kicked).toBe(before + 1);
		});

		test('leaves it to a health monitor already watching the instance', async () => {
			const id = row('running');
			watched.add(id);
			const before = kicked;
			expect((await fetch(`${base}${proxyPathFor(id)}`)).status).toBe(503);
			expect(kicked).toBe(before);
		});
	});
});
