import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	mock,
	setSystemTime,
	test
} from 'bun:test';
import type { MochiEvent, MochiResolveFn } from 'mochi-framework';
import * as config from './config.server.ts';
import { basicAuth, pinServer, wsUpgradeAllowed } from './auth.server.ts';
import { PROXY_PREFIX, proxyRoutes } from './proxy.server.ts';

const HOST = 'codebay.test';
const ORIGIN = `http://${HOST}`;
const PASSWORD = 'hunter2';

/**
 * `BASIC_AUTH_PASSWORD` is a module const, so each block pins the value it needs rather than
 * inheriting whatever the developer happens to have exported. Snapshotted before any mocking
 * so the override never compounds; `auth.server.ts` reads it through a live binding, which is
 * why re-mocking works on the already-imported module above.
 */
const realConfig = { ...config };
function setPassword(password: string): void {
	mock.module('./config.server.ts', () => ({ ...realConfig, BASIC_AUTH_PASSWORD: password }));
}

interface ReqOpts {
	method?: string;
	/** Omitted means no `Origin` header at all — i.e. a non-browser client. */
	origin?: string;
	/** Omitted means no `Authorization` header. */
	password?: string;
	username?: string;
	upgrade?: boolean;
	csrf?: boolean;
}

function request(path: string, o: ReqOpts = {}): Request {
	const headers = new Headers({ host: HOST });
	if (o.origin !== undefined) headers.set('origin', o.origin);
	if (o.password !== undefined) {
		headers.set('authorization', `Basic ${btoa(`${o.username ?? 'admin'}:${o.password}`)}`);
	}
	if (o.upgrade) {
		headers.set('upgrade', 'websocket');
		headers.set('connection', 'Upgrade');
	}
	if (o.csrf) headers.set('x-codebay-request', '1');
	return new Request(`http://${HOST}${path}`, { method: o.method ?? 'GET', headers });
}

/** Stands in for Bun's server, whose `requestIP` is the only part the gate reads. */
function serverFor(address: string): never {
	return { requestIP: () => ({ address, family: 'IPv4', port: 40000 }) } as never;
}

/** `resolved` is the assertion that matters: a rejected request must never reach the route. */
async function run(
	req: Request,
	address = '192.0.2.1'
): Promise<{ status: number; resolved: boolean; res: Response }> {
	let resolved = false;
	const resolve: MochiResolveFn = async () => {
		resolved = true;
		return new Response('reached the route');
	};
	const event = {
		request: req,
		url: new URL(req.url),
		locals: {},
		kind: 'api',
		isWarmup: false,
		server: serverFor(address)
	} as MochiEvent;
	const res = await basicAuth({ event, resolve });
	return { status: res.status, resolved, res };
}

// Terminal-mode instances reach ttyd over `/p/:id/ws`, the same proxy route the IDE uses for
// code-server. Neither has auth of its own, so this gate is the only thing in front of a
// writable shell — hence the "never reached the route" assertion on every rejection.
const TERMINAL_WS = `${PROXY_PREFIX}/term1/ws`;
const PROXY_HTTP = `${PROXY_PREFIX}/term1/`;

afterAll(() => setPassword(realConfig.BASIC_AUTH_PASSWORD));

describe('auth gate with no password (the local-dev default)', () => {
	beforeAll(() => setPassword(''));

	test('accepts a same-origin WebSocket upgrade', () => {
		expect(wsUpgradeAllowed(request(TERMINAL_WS, { origin: ORIGIN, upgrade: true }))).toBe(true);
	});

	test('rejects cross-site WebSocket hijacking even with no password set', () => {
		expect(
			wsUpgradeAllowed(request(TERMINAL_WS, { origin: 'https://evil.com', upgrade: true }))
		).toBe(false);
	});

	test('rejects an opaque `Origin: null` (sandboxed iframe)', () => {
		expect(wsUpgradeAllowed(request(TERMINAL_WS, { origin: 'null', upgrade: true }))).toBe(false);
	});

	test('rejects an origin that merely has the host as a prefix', () => {
		expect(
			wsUpgradeAllowed(request(TERMINAL_WS, { origin: `http://${HOST}.evil.com`, upgrade: true }))
		).toBe(false);
	});

	test('rejects the same host on a different port', () => {
		expect(
			wsUpgradeAllowed(request(TERMINAL_WS, { origin: `http://${HOST}:1234`, upgrade: true }))
		).toBe(false);
	});

	test('allows a missing Origin, which is how non-browser clients present', () => {
		expect(wsUpgradeAllowed(request(TERMINAL_WS, { upgrade: true }))).toBe(true);
	});

	test('handle rejects a cross-origin upgrade before it reaches the proxy', async () => {
		const { status, resolved } = await run(
			request(TERMINAL_WS, { origin: 'https://evil.com', upgrade: true })
		);
		expect(status).toBe(403);
		expect(resolved).toBe(false);
	});

	test('handle passes a same-origin upgrade through', async () => {
		const { resolved } = await run(request(TERMINAL_WS, { origin: ORIGIN, upgrade: true }));
		expect(resolved).toBe(true);
	});

	test('mutating /api/ call without the CSRF header is refused', async () => {
		const { status, resolved } = await run(
			request('/api/instances/term1/split', { method: 'POST', origin: ORIGIN })
		);
		expect(status).toBe(403);
		expect(resolved).toBe(false);
	});

	test('mutating /api/ call with the CSRF header is allowed', async () => {
		const { resolved } = await run(
			request('/api/instances/term1/split', { method: 'POST', origin: ORIGIN, csrf: true })
		);
		expect(resolved).toBe(true);
	});

	test('the container bridge is exempt from the CSRF header', async () => {
		const { resolved } = await run(request('/api/bridge/attention', { method: 'POST' }));
		expect(resolved).toBe(true);
	});
});

describe('auth gate with a password set', () => {
	beforeAll(() => setPassword(PASSWORD));

	test('proxied HTTP without credentials is challenged', async () => {
		const { status, resolved, res } = await run(request(PROXY_HTTP, { origin: ORIGIN }));
		expect(status).toBe(401);
		expect(res.headers.get('WWW-Authenticate')).toContain('Basic');
		expect(resolved).toBe(false);
	});

	test('a wrong password is refused', async () => {
		const { status, resolved } = await run(
			request(PROXY_HTTP, { origin: ORIGIN, password: 'wrong' })
		);
		expect(status).toBe(401);
		expect(resolved).toBe(false);
	});

	test('a wrong username is refused even with the right password', async () => {
		const { status, resolved } = await run(
			request(PROXY_HTTP, { origin: ORIGIN, username: 'root', password: PASSWORD })
		);
		expect(status).toBe(401);
		expect(resolved).toBe(false);
	});

	test('correct credentials pass through', async () => {
		const { resolved } = await run(request(PROXY_HTTP, { origin: ORIGIN, password: PASSWORD }));
		expect(resolved).toBe(true);
	});

	test('the terminal WebSocket without credentials never reaches the proxy', async () => {
		const { status, resolved } = await run(request(TERMINAL_WS, { origin: ORIGIN, upgrade: true }));
		expect(status).toBe(401);
		expect(resolved).toBe(false);
	});

	test('the terminal WebSocket with credentials but a foreign origin is refused', async () => {
		const { status, resolved } = await run(
			request(TERMINAL_WS, { origin: 'https://evil.com', upgrade: true, password: PASSWORD })
		);
		expect(status).toBe(403);
		expect(resolved).toBe(false);
	});

	test('the terminal WebSocket with correct same-origin credentials is allowed', async () => {
		const { resolved } = await run(
			request(TERMINAL_WS, { origin: ORIGIN, upgrade: true, password: PASSWORD })
		);
		expect(resolved).toBe(true);
	});

	test('wsUpgradeAllowed requires credentials once a password is set', () => {
		expect(wsUpgradeAllowed(request('/api/stream', { origin: ORIGIN, upgrade: true }))).toBe(false);
		expect(
			wsUpgradeAllowed(request('/api/stream', { origin: ORIGIN, upgrade: true, password: 'wrong' }))
		).toBe(false);
		expect(
			wsUpgradeAllowed(
				request('/api/stream', { origin: ORIGIN, upgrade: true, password: PASSWORD })
			)
		).toBe(true);
	});

	test('the container bridge stays reachable without the app password', async () => {
		const { resolved } = await run(request('/api/bridge/attention', { method: 'POST' }));
		expect(resolved).toBe(true);
	});
});

describe('failed sign-in throttle', () => {
	type Pinned = typeof globalThis & {
		__codebayServer?: unknown;
		__codebayAuthStrikes?: Map<string, unknown>;
	};
	const pinned = globalThis as Pinned;
	const previousServer = pinned.__codebayServer;

	beforeAll(() => setPassword(PASSWORD));
	afterEach(() => setSystemTime());
	afterAll(() => {
		pinned.__codebayServer = previousServer;
		pinned.__codebayAuthStrikes?.clear();
	});

	const guess = (n: number, address: string) =>
		run(request(PROXY_HTTP, { origin: ORIGIN, password: `guess-${n}` }), address);
	const signIn = (address: string) =>
		run(request(PROXY_HTTP, { origin: ORIGIN, password: PASSWORD }), address);
	const upgrade = (password: string) =>
		wsUpgradeAllowed(request('/api/stream', { origin: ORIGIN, upgrade: true, password }));

	test('a client that keeps guessing is locked out, even once it guesses right', async () => {
		for (let n = 0; n < 50; n++) await guess(n, '198.51.100.1');
		const { status, resolved, res } = await signIn('198.51.100.1');
		expect(status).toBe(429);
		expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
		expect(resolved).toBe(false);
	});

	test('another client is unaffected by someone else being locked out', async () => {
		for (let n = 0; n < 50; n++) await guess(n, '198.51.100.2');
		expect((await signIn('198.51.100.2')).status).toBe(429);
		expect((await signIn('198.51.100.3')).resolved).toBe(true);
	});

	test('a stale credential replayed over and over (an open tab after a password change) is one guess', async () => {
		for (let n = 0; n < 50; n++) await guess(0, '198.51.100.4');
		expect((await signIn('198.51.100.4')).resolved).toBe(true);
		// Nine more distinct guesses make ten, which proves the fifty replays counted as exactly one.
		for (let n = 1; n < 10; n++) await guess(n, '198.51.100.4');
		expect((await signIn('198.51.100.4')).status).toBe(429);
	});

	test('the lockout expires', async () => {
		for (let n = 0; n < 50; n++) await guess(n, '198.51.100.5');
		expect((await signIn('198.51.100.5')).status).toBe(429);
		setSystemTime(new Date(Date.now() + 2 * 60_000));
		expect((await signIn('198.51.100.5')).resolved).toBe(true);
	});

	test('repeat offenders wait longer each time', async () => {
		const start = Date.now();
		for (let n = 0; n < 50; n++) await guess(n, '198.51.100.6');
		setSystemTime(new Date(start + 2 * 60_000));
		for (let n = 50; n < 100; n++) await guess(n, '198.51.100.6');
		const { res } = await signIn('198.51.100.6');
		expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(60);
	});

	test('a lockout earned over HTTP also closes the Mochi.ws upgrade path', async () => {
		for (let n = 0; n < 50; n++) await guess(n, '198.51.100.7');
		pinServer(serverFor('198.51.100.7'));
		expect(upgrade(PASSWORD)).toBe(false);
		pinServer(serverFor('198.51.100.8'));
		expect(upgrade(PASSWORD)).toBe(true);
	});

	test('guesses over the Mochi.ws upgrade path lock it out too', () => {
		pinServer(serverFor('198.51.100.9'));
		for (let n = 0; n < 50; n++) upgrade(`guess-${n}`);
		expect(upgrade(PASSWORD)).toBe(false);
	});

	test('addresses in one IPv6 /64 share a lockout; another /64 does not', async () => {
		for (let n = 0; n < 50; n++) await guess(n, `2001:db8:1:2::${n.toString(16)}`);
		expect((await signIn('2001:db8:1:2:ffff:ffff:ffff:ffff')).status).toBe(429);
		expect((await signIn('2001:db8:1:3::1')).resolved).toBe(true);
	});

	test('loopback is never locked out, since a local reverse proxy puts every client there', async () => {
		for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '::1']) {
			for (let n = 0; n < 50; n++) await guess(n, address);
			expect((await signIn(address)).resolved).toBe(true);
		}
	});

	test("a proxied app's own non-Basic Authorization header is not a guess", async () => {
		for (let n = 0; n < 50; n++) {
			const req = request(PROXY_HTTP, { origin: ORIGIN });
			req.headers.set('authorization', `Bearer token-${n}`);
			await run(req, '198.51.100.10');
		}
		expect((await signIn('198.51.100.10')).resolved).toBe(true);
	});
});

describe('proxy route wiring', () => {
	// `Mochi.ws` routes are dispatched by Bun directly and never reach the handle chain. Moving
	// the proxy onto one would silently unauthenticate every instance, terminal and IDE alike.
	test('the proxy wildcard is a handle-wrapped route, not a Mochi.ws route', () => {
		const route = proxyRoutes[`${PROXY_PREFIX}/:id/*`];
		expect(route).toBeDefined();
		expect(route).not.toHaveProperty('__mochiWs');
	});
});
