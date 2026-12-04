import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import { deleteInstanceRow, insertInstance, type InstanceRow } from './db.server.ts';
import {
	listenForInstance,
	stopListeningForInstance,
	surfaceUrl
} from './instance-origin.server.ts';
import { encodeSession, sessionCookieName } from './capability.server.ts';
import { BRIDGE_PATH } from './frame-bridge.ts';

const MANAGER = 'http://localhost:6969';

interface StubSocket {
	path: string;
	cookie: string | null;
	authorization: string | null;
}

/** Echoes what reached it, so a test can assert on exactly what the container would see. */
function stubUpstream(): Server<StubSocket> {
	return Bun.serve<StubSocket>({
		port: 0,
		hostname: '127.0.0.1',
		fetch(req, server) {
			const url = new URL(req.url);
			if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
				const proto = req.headers.get('sec-websocket-protocol')?.split(',')[0]?.trim();
				return server.upgrade(req, {
					data: {
						path: url.pathname + url.search,
						cookie: req.headers.get('cookie'),
						authorization: req.headers.get('authorization')
					},
					headers: proto ? { 'Sec-WebSocket-Protocol': proto } : undefined
				})
					? undefined
					: new Response('no', { status: 400 });
			}
			if (url.pathname === '/') {
				return new Response('<html><head><title>workbench</title></head><body></body></html>', {
					headers: { 'content-type': 'text/html' }
				});
			}
			return Response.json({
				path: url.pathname + url.search,
				cookie: req.headers.get('cookie'),
				authorization: req.headers.get('authorization')
			});
		},
		websocket: {
			open(ws) {
				ws.send(`hello ${ws.data.path}`);
			},
			message(ws, msg) {
				if (msg === 'whoami') {
					ws.send(JSON.stringify({ cookie: ws.data.cookie, authorization: ws.data.authorization }));
				} else ws.send(msg);
			}
		}
	});
}

async function freePort(): Promise<number> {
	const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
	const port = s.port!;
	s.stop(true);
	return port;
}

interface Inst {
	row: InstanceRow;
	upstream: Server<StubSocket>;
	/** What the browser calls this origin's host. */
	host: string;
	origin: string;
}

async function makeInstance(
	mode: 'ide' | 'terminal',
	surfaceSecret: string | null = null
): Promise<Inst> {
	const upstream = stubUpstream();
	const originPort = await freePort();
	const row: InstanceRow = {
		id: crypto.randomUUID(),
		name: `t-${mode}`,
		source_path: '/tmp/x',
		workspace_path: '/tmp/x',
		host_port: upstream.port!,
		container_id: 'c',
		remote_workspace_folder: '/workspaces/x',
		status: 'running',
		error: null,
		created_at: Date.now(),
		bridge_token: 'tok',
		remote_user: null,
		image_source: null,
		avatar: null,
		mode,
		terminal_split: 0,
		config_migrated: 1,
		origin_port: originPort,
		surface_secret: surfaceSecret
	};
	insertInstance(row);
	expect(listenForInstance(row.id, originPort)).toBe(true);
	return {
		row,
		upstream,
		host: `localhost:${originPort}`,
		origin: `http://localhost:${originPort}`
	};
}

/** A shell asking the manager for a URL, as `POST /api/instances/:id/surface` does. */
function mint(inst: Inst, kind: 'frame' | 'socket', arg?: string): URL {
	const req = new Request(`${MANAGER}/api/instances/${inst.row.id}/surface`, {
		method: 'POST',
		headers: { origin: MANAGER, host: 'localhost:6969' }
	});
	return new URL(surfaceUrl(req, inst.row, kind, arg));
}

/** Requests go to loopback, with the `Host` a browser would send. */
function at(
	inst: Inst,
	path: string,
	headers: Record<string, string> = {},
	init: RequestInit = {}
) {
	return fetch(`http://127.0.0.1:${inst.row.origin_port}${path}`, {
		redirect: 'manual',
		...init,
		headers: { host: inst.host, ...headers }
	});
}

/** Redeems a fresh ticket the way the iframe does, returning the cookie it was given. */
async function enter(inst: Inst): Promise<string> {
	const url = mint(inst, 'frame');
	const res = await at(inst, url.pathname + url.search, {
		'sec-fetch-site': 'same-site',
		'sec-fetch-dest': 'iframe'
	});
	expect(res.status).toBe(200);
	const setCookie = res.headers.get('set-cookie')!;
	return setCookie.split(';')[0]!;
}

function openSocket(
	url: string,
	headers: Record<string, string>,
	protocols?: string[]
): Promise<{ ok: boolean; first?: string }> {
	return new Promise((resolve) => {
		const ws = new WebSocket(url, { headers, protocols } as unknown as string[]);
		const timer = setTimeout(() => resolve({ ok: false }), 3000);
		ws.onmessage = (e) => {
			clearTimeout(timer);
			resolve({ ok: true, first: String(e.data) });
			ws.close();
		};
		ws.onerror = () => {
			clearTimeout(timer);
			resolve({ ok: false });
		};
		ws.onclose = () => {
			clearTimeout(timer);
			resolve({ ok: false });
		};
	});
}

/** Sends `frames` once open; resolves with everything received, the upstream's hello first. */
function exchange(
	url: string,
	headers: Record<string, string>,
	frames: (string | Uint8Array<ArrayBuffer>)[],
	protocols?: string[]
): Promise<string[]> {
	return new Promise((resolve) => {
		const ws = new WebSocket(url, { headers, protocols } as unknown as string[]);
		ws.binaryType = 'arraybuffer';
		const got: string[] = [];
		const done = () => {
			clearTimeout(timer);
			ws.close();
			resolve(got);
		};
		const timer = setTimeout(done, 3000);
		ws.onopen = () => {
			for (const frame of frames) ws.send(frame);
		};
		ws.onmessage = (e) => {
			got.push(
				typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data as ArrayBuffer)
			);
			if (got.length === frames.length + 1) done();
		};
		ws.onclose = done;
	});
}

const SECRET_A = 'a'.repeat(64);
const SECRET_TERM = 'c'.repeat(64);

let a: Inst;
/** Predates the surface secret, as a row not yet rebuilt since upgrading does. */
let b: Inst;
let term: Inst;

beforeAll(async () => {
	a = await makeInstance('ide', SECRET_A);
	b = await makeInstance('ide');
	term = await makeInstance('terminal', SECRET_TERM);
});

afterAll(() => {
	for (const i of [a, b, term]) {
		stopListeningForInstance(i.row.id);
		// The run shares one DB, so a leftover row would skew another file's usedPorts().
		deleteInstanceRow(i.row.id);
		i.upstream.stop(true);
	}
});

describe('each instance gets an origin of its own', () => {
	test('distinct from the manager and from every other instance', () => {
		const origins = [MANAGER, mint(a, 'frame').origin, mint(b, 'frame').origin];
		expect(new Set(origins).size).toBe(3);
		expect(mint(a, 'frame').origin).toBe(a.origin);
	});

	test('the ticket opens the editor, and the cookie it sets is HttpOnly and SameSite=Strict', async () => {
		const url = mint(a, 'frame');
		expect(url.pathname).toBe('/__codebay/enter');
		expect(url.searchParams.get('next')).toBe('/?folder=%2Fworkspaces%2Fx');
		const res = await at(a, url.pathname + url.search, { 'sec-fetch-site': 'same-site' });
		expect(res.status).toBe(200);
		expect(res.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict/);
		expect(res.headers.get('content-security-policy')).toContain(
			`frame-ancestors 'self' ${MANAGER}`
		);
		expect(await res.text()).toContain('location.replace("/?folder=%2Fworkspaces%2Fx")');
	});

	test('the editor is proxied, framed only by the manager, with the key bridge injected', async () => {
		const cookie = await enter(a);
		const res = await at(a, '/?folder=x', { cookie, 'sec-fetch-site': 'same-origin' });
		expect(res.status).toBe(200);
		expect(res.headers.get('content-security-policy')).toContain(
			`frame-ancestors 'self' ${MANAGER}`
		);
		expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
		const html = await res.text();
		expect(html).toContain(`<script src="${BRIDGE_PATH}"></script></head>`);
		const bridge = await at(a, BRIDGE_PATH, { cookie, 'sec-fetch-site': 'same-origin' });
		expect(await bridge.text()).toContain(JSON.stringify(MANAGER));
	});

	test('a path on the instance origin reaches the container, never a manager route', async () => {
		const cookie = await enter(a);
		const res = await at(a, '/api/browse?path=/', { cookie, 'sec-fetch-site': 'same-origin' });
		expect(((await res.json()) as { path: string }).path).toBe('/api/browse?path=/');
	});

	test('the container never sees a capability or the app password', async () => {
		const cookieA = await enter(a);
		const cookieB = await enter(b);
		const res = await at(a, '/echo', {
			cookie: `${cookieA}; ${cookieB}; theme=dark`,
			authorization: 'Basic YWRtaW46aHVudGVyMg==',
			'sec-fetch-site': 'same-origin'
		});
		const seen = (await res.json()) as { cookie: string | null; authorization: string | null };
		expect(seen.cookie).toBe(`code-server-session=${SECRET_A}; theme=dark`);
		expect(seen.authorization).toBeNull();
	});
});

describe('the proxy, not the browser, holds the surface credential', () => {
	const echo = async (inst: Inst, cookie: string) =>
		(
			(await (await at(inst, '/echo', { cookie, 'sec-fetch-site': 'same-origin' })).json()) as {
				cookie: string | null;
			}
		).cookie;

	test("code-server's session cookie comes from the proxy, never from the page", async () => {
		const cookie = await enter(a);
		const forged = `code-server-session=forged; ${cookie}; code-server-session =also`;
		expect(await echo(a, forged)).toBe(`code-server-session=${SECRET_A}`);
	});

	test('a row that predates the secret sends no session cookie', async () => {
		const cookie = await enter(b);
		expect(await echo(b, `${cookie}; theme=dark`)).toBe('theme=dark');
	});

	test("the editor's WebSocket handshake carries the session cookie", async () => {
		const cookie = await enter(a);
		const [, who] = await exchange(
			`ws://127.0.0.1:${a.row.origin_port}/socket`,
			{ host: a.host, origin: a.origin, cookie },
			['whoami']
		);
		expect(JSON.parse(who!)).toEqual({
			cookie: `code-server-session=${SECRET_A}`,
			authorization: null
		});
	});

	test('ttyd gets Basic auth on the handshake and its AuthToken in the first frame', async () => {
		const url = mint(term, 'socket');
		const token = btoa(`codebay:${SECRET_TERM}`);
		const init = new TextEncoder().encode(JSON.stringify({ AuthToken: '', columns: 80, rows: 24 }));
		const [, first, who] = await exchange(
			`ws://127.0.0.1:${term.row.origin_port}${url.pathname}${url.search}`,
			{ host: term.host, origin: MANAGER },
			[init, 'whoami'],
			['tty']
		);
		expect(JSON.parse(first!)).toEqual({ AuthToken: token, columns: 80, rows: 24 });
		expect(JSON.parse(who!)).toEqual({ cookie: null, authorization: `Basic ${token}` });
	});

	test('neither surface URL carries the secret', () => {
		expect(mint(a, 'frame').href).not.toContain(SECRET_A);
		expect(mint(term, 'socket').href).not.toContain(SECRET_TERM);
	});
});

describe('a missing or wrong capability is refused', () => {
	test('HTTP with no cookie', async () => {
		expect((await at(a, '/')).status).toBe(401);
	});

	test('HTTP with a forged or tampered cookie', async () => {
		const name = sessionCookieName(a.row.id);
		expect((await at(a, '/', { cookie: `${name}=junk` })).status).toBe(401);
		const real = (await enter(a)).split('=')[1]!;
		expect((await at(a, '/', { cookie: `${name}=${real.slice(0, -2)}xx` })).status).toBe(401);
	});

	test('a session minted for an earlier incarnation of the instance', async () => {
		const stale = encodeSession({
			id: a.row.id,
			createdAt: a.row.created_at - 1,
			host: a.host,
			managerOrigin: MANAGER,
			issuedAt: Date.now()
		});
		expect((await at(a, '/', { cookie: `${sessionCookieName(a.row.id)}=${stale}` })).status).toBe(
			401
		);
	});

	test('a decoy planted beside the real cookie does not lock the editor out', async () => {
		const cookie = await enter(a);
		const res = await at(a, '/', {
			cookie: `${sessionCookieName(a.row.id)}=decoy; ${cookie}`,
			'sec-fetch-site': 'same-origin'
		});
		expect(res.status).toBe(200);
	});

	test('a used, unknown or expired ticket', async () => {
		const url = mint(a, 'frame');
		const path = url.pathname + url.search;
		expect((await at(a, path)).status).toBe(200);
		expect((await at(a, path)).status).toBe(403);
		expect((await at(a, '/__codebay/enter?ticket=nope&next=/')).status).toBe(403);
	});

	test('a ticket arriving cross-site', async () => {
		const url = mint(a, 'frame');
		const res = await at(a, url.pathname + url.search, { 'sec-fetch-site': 'cross-site' });
		expect(res.status).toBe(403);
		expect(res.headers.get('set-cookie')).toBeNull();
	});

	test('an editor WebSocket with no cookie', async () => {
		const r = await openSocket(`ws://127.0.0.1:${a.row.origin_port}/socket`, {
			host: a.host,
			origin: a.origin
		});
		expect(r.ok).toBe(false);
	});

	test('a terminal WebSocket with no, a wrong, or a reused ticket', async () => {
		const base = `ws://127.0.0.1:${term.row.origin_port}/ws`;
		const headers = { host: term.host, origin: MANAGER };
		expect((await openSocket(base, headers, ['tty'])).ok).toBe(false);
		expect((await openSocket(`${base}?codebay_ticket=nope`, headers, ['tty'])).ok).toBe(false);
		const url = mint(term, 'socket', 'shell');
		const dial = `ws://127.0.0.1:${term.row.origin_port}${url.pathname}${url.search}`;
		const first = await openSocket(dial, headers, ['tty']);
		expect(first.ok).toBe(true);
		// The ticket is stripped before ttyd sees the URL; `arg` passes through.
		expect(first.first).toBe('hello /ws?arg=shell');
		expect((await openSocket(dial, headers, ['tty'])).ok).toBe(false);
	});

	test('a terminal WebSocket ticket dialled from any origin but the manager that minted it', async () => {
		const url = mint(term, 'socket');
		const r = await openSocket(
			`ws://127.0.0.1:${term.row.origin_port}${url.pathname}${url.search}`,
			{ host: term.host, origin: a.origin },
			['tty']
		);
		expect(r.ok).toBe(false);
	});

	test('a terminal origin serves no HTTP at all, so no container HTML lands on any origin', async () => {
		expect((await at(term, '/')).status).toBe(404);
	});
});

describe('instance A cannot reach instance B', () => {
	test("A's cookie does not open B", async () => {
		const cookieA = await enter(a);
		const forB = cookieA.replace(sessionCookieName(a.row.id), sessionCookieName(b.row.id));
		expect((await at(b, '/', { cookie: cookieA, 'sec-fetch-site': 'same-origin' })).status).toBe(
			401
		);
		expect((await at(b, '/', { cookie: forB, 'sec-fetch-site': 'same-origin' })).status).toBe(401);
	});

	test("a request from A's page to B is refused even though the browser attaches B's cookie", async () => {
		const cookieB = await enter(b);
		// Ports on one host are same-site, so this is exactly what A's fetch or <script src> sends.
		for (const site of ['same-site', 'cross-site']) {
			const res = await at(b, '/', { cookie: cookieB, 'sec-fetch-site': site });
			expect(res.status).toBe(403);
		}
	});

	test("A's page opening a WebSocket to B is refused", async () => {
		const cookieB = await enter(b);
		const r = await openSocket(`ws://127.0.0.1:${b.row.origin_port}/socket`, {
			host: b.host,
			origin: a.origin,
			cookie: cookieB
		});
		expect(r.ok).toBe(false);
		const own = await openSocket(`ws://127.0.0.1:${b.row.origin_port}/socket`, {
			host: b.host,
			origin: b.origin,
			cookie: cookieB
		});
		expect(own.ok).toBe(true);
	});

	test("a ticket minted for A does not redeem at B's origin", async () => {
		const url = mint(a, 'frame');
		expect((await at(b, url.pathname + url.search)).status).toBe(403);
	});

	test('without Fetch Metadata, a cross-origin unsafe method is still refused', async () => {
		const cookieB = await enter(b);
		const res = await at(b, '/echo', { cookie: cookieB, origin: a.origin }, { method: 'POST' });
		expect(res.status).toBe(403);
	});
});

describe('Host is validated on the instance origin', () => {
	test('a session only works at the exact Host it was issued for (DNS rebinding)', async () => {
		const cookie = await enter(a);
		const port = a.row.origin_port!;
		for (const host of [`evil.test:${port}`, `127.0.0.1:${port}`, `localhost:${port + 1}`]) {
			const res = await at(a, '/', { cookie, host, 'sec-fetch-site': 'same-origin' });
			expect(res.status).toBe(401);
		}
	});

	test('a ticket only redeems at the Host it was minted for', async () => {
		const url = mint(a, 'frame');
		const res = await at(a, url.pathname + url.search, {
			host: `evil.test:${a.row.origin_port}`
		});
		expect(res.status).toBe(403);
	});

	test('a rebound WebSocket is refused even with a valid cookie', async () => {
		const cookie = await enter(a);
		const evil = `evil.test:${a.row.origin_port}`;
		const r = await openSocket(`ws://127.0.0.1:${a.row.origin_port}/socket`, {
			host: evil,
			origin: `http://${evil}`,
			cookie
		});
		expect(r.ok).toBe(false);
	});
});
