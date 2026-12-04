import { randomBytes } from 'node:crypto';
import type { Server } from 'bun';
import { getInstance, type InstanceRow } from './db.server.ts';
import { HOST, INSTANCE_ORIGIN, INSTANCE_PORT, PUBLIC_ORIGIN } from './config.server.ts';
import {
	SESSION_REFRESH_AFTER_MS,
	cookieValues,
	decodeSession,
	encodeSession,
	mintTicket,
	redeemTicket,
	sessionCookieName,
	sessionSetCookie,
	stripCapabilityCookies,
	type Session,
	type TicketKind
} from './capability.server.ts';
import {
	proxyHttp,
	relayWebsocket,
	requestedSubprotocols,
	type RelayState
} from './proxy.server.ts';
import { idFromHost, parseOriginTemplate, templateOrigin } from './origin-template.ts';
import { BRIDGE_PATH, ENTER_PATH } from './frame-bridge.ts';
import { SURFACE_USER } from './devcontainer.server.ts';

/** ttyd's socket path; terminal-mode origins serve nothing else. */
const TTYD_SOCKET_PATH = '/ws';

/** Under a non-argon2 `HASHED_PASSWORD`, code-server compares this cookie to it verbatim. */
const CODE_SERVER_SESSION = 'code-server-session';

/** Query parameter a ticketed WebSocket carries; stripped before ttyd sees the URL. */
export const SOCKET_TICKET_PARAM = 'codebay_ticket';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const template = INSTANCE_ORIGIN ? parseOriginTemplate(INSTANCE_ORIGIN) : null;

export const instanceOriginMode = (): 'port' | 'host' => (template ? 'host' : 'port');

/** Secure only where the browser reached us over TLS, which only a host template can promise. */
const secureCookies = template?.protocol === 'https:';

interface SocketData {
	relay: RelayState;
}

type InstanceServer = Server<SocketData>;

/** Keyed by instance id in port mode, or by `*` for the single host-mode listener. */
const globalForOrigins = globalThis as unknown as {
	__codebayOrigins?: Map<string, InstanceServer>;
};
const listeners: Map<string, InstanceServer> = (globalForOrigins.__codebayOrigins ??= new Map());

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, {
		status,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			...headers
		}
	});
}

/**
 * The browser's own view of the manager, which is what an instance origin has to sit beside —
 * `event.url` can't say, since Mochi rewrites it to PUBLIC_ORIGIN.
 */
export function managerOriginOf(request: Request): string {
	const origin = request.headers.get('origin');
	if (origin) {
		try {
			const url = new URL(origin);
			if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
		} catch {
			/* fall through */
		}
	}
	const host = request.headers.get('host');
	return host ? `http://${host}` : PUBLIC_ORIGIN;
}

/** Null when the instance has no origin yet (port mode before its listener is up). */
export function instanceOriginFor(managerOrigin: string, row: InstanceRow): string | null {
	if (template) return templateOrigin(template, row.id);
	if (!row.origin_port) return null;
	const url = new URL(managerOrigin);
	if (url.protocol === 'https:') {
		throw new Error(
			'Codebay is served over https, but per-instance origins are plain-http ports. Set INSTANCE_ORIGIN (see the README) to serve them behind your proxy.'
		);
	}
	return `http://${url.hostname}:${row.origin_port}`;
}

/** Opens the workspace folder, where code-server would otherwise reopen whatever it last had. */
function editorPath(row: InstanceRow): string {
	return row.remote_workspace_folder
		? `/?folder=${encodeURIComponent(row.remote_workspace_folder)}`
		: '/';
}

/** The URL the shell hands an iframe or WebSocket; each one carries a fresh single-use ticket. */
export function surfaceUrl(
	request: Request,
	row: InstanceRow,
	kind: TicketKind,
	arg?: string
): string {
	if (row.status !== 'running') throw new Error('Instance is not running');
	if (kind === 'frame' && row.mode !== 'ide') throw new Error('Terminal instances have no editor');
	if (kind === 'socket' && row.mode !== 'terminal')
		throw new Error('Only terminal instances have a socket');
	const managerOrigin = managerOriginOf(request);
	const origin = instanceOriginFor(managerOrigin, row);
	if (!origin) throw new Error('Instance origin is not ready yet');
	const url = new URL(origin);
	const ticket = mintTicket({ id: row.id, kind, host: url.host, managerOrigin });
	if (kind === 'frame') {
		url.pathname = ENTER_PATH;
		url.searchParams.set('ticket', ticket);
		url.searchParams.set('next', editorPath(row));
		return url.toString();
	}
	url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
	url.pathname = TTYD_SOCKET_PATH;
	if (arg) url.searchParams.set('arg', arg);
	url.searchParams.set(SOCKET_TICKET_PARAM, ticket);
	return url.toString();
}

/** Only an in-origin path: anything else would turn the redirect into an open one. */
function safeNext(raw: string | null): string {
	if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
	// eslint-disable-next-line no-control-regex
	return /[\u0000-\u001f\u007f]/.test(raw) ? '/' : raw;
}

/** `<` escaped so the value can never close the script element it is inlined into. */
const jsString = (value: string) => JSON.stringify(value).replaceAll('<', '\\u003c');

/**
 * Served from the instance origin, so a redirect here would make the editor's first request carry
 * the manager as its initiator — `same-site`, which the gate below refuses. Navigating from this
 * document instead makes it `same-origin`, and `replace` keeps the ticket out of history.
 */
function enterPage(next: string, nonce: string): string {
	return (
		`<!doctype html><meta charset="utf-8"><title>Opening…</title>` +
		`<script nonce="${nonce}">location.replace(${jsString(next)})</script>`
	);
}

function enter(request: Request, url: URL, row: InstanceRow, host: string): Response {
	if (request.method !== 'GET') return text(405, 'Method Not Allowed');
	if (row.mode !== 'ide') return text(404, 'Not found');
	// A ticket is a capability on its own, but there is no legitimate cross-site way to arrive here.
	if (request.headers.get('sec-fetch-site') === 'cross-site') return text(403, 'Forbidden');
	const ticket = redeemTicket(url.searchParams.get('ticket') ?? '', {
		id: row.id,
		kind: 'frame',
		host
	});
	if (!ticket) {
		return text(
			403,
			'This link has expired or was already used. Reopen the instance from Codebay.'
		);
	}
	const session = encodeSession({
		id: row.id,
		createdAt: row.created_at,
		host,
		managerOrigin: ticket.managerOrigin,
		issuedAt: Date.now()
	});
	const nonce = randomBytes(16).toString('base64');
	return new Response(enterPage(safeNext(url.searchParams.get('next')), nonce), {
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'referrer-policy': 'no-referrer',
			'set-cookie': sessionSetCookie(row.id, session, secureCookies),
			'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'self' ${ticket.managerOrigin}`
		}
	});
}

/** Any of the values under this instance's cookie name, since a sibling origin can plant decoys. */
function sessionFor(request: Request, row: InstanceRow, host: string): Session | null {
	for (const value of cookieValues(request.headers.get('cookie'), sessionCookieName(row.id))) {
		const s = decodeSession(value);
		if (s && s.id === row.id && s.createdAt === row.created_at && s.host === host) return s;
	}
	return null;
}

/** A browser always sends Origin on a WebSocket, so a missing one is refused rather than trusted. */
function originIs(request: Request, host: string, required: boolean): boolean {
	const origin = request.headers.get('origin');
	if (origin == null) return !required;
	try {
		return new URL(origin).host === host;
	} catch {
		return false;
	}
}

/** Strictly the Basic-Auth-free editor's own traffic: the app password never reaches a container. */
function upstreamHeaders(headers: Headers, secret: string | null): void {
	headers.delete('authorization');
	const kept = (stripCapabilityCookies(headers.get('cookie')) ?? '')
		.split(';')
		.filter((part) => part.trim() && part.split('=')[0]!.trim() !== CODE_SERVER_SESSION);
	// First, since code-server's cookie parser keeps the first of a repeated name.
	if (secret) kept.unshift(`${CODE_SERVER_SESSION}=${secret}`);
	if (kept.length) headers.set('cookie', kept.map((part) => part.trim()).join('; '));
	else headers.delete('cookie');
}

/** ttyd checks this on top of the handshake's Basic auth, so the browser never needs the secret. */
export function withTtydAuthToken(token: string): (frame: string | Buffer) => string | Buffer {
	return (frame) => {
		let init: unknown;
		try {
			init = JSON.parse(typeof frame === 'string' ? frame : frame.toString('utf8'));
		} catch {
			return frame;
		}
		if (!init || typeof init !== 'object' || Array.isArray(init)) return frame;
		const out = JSON.stringify({ ...init, AuthToken: token });
		return typeof frame === 'string' ? out : Buffer.from(out);
	};
}

function upstreamPort(row: InstanceRow): number | null {
	return row.status === 'running' ? row.host_port : null;
}

function upgrade(
	request: Request,
	server: InstanceServer,
	relay: Pick<RelayState, 'upstreamWsUrl' | 'upstreamHeaders' | 'rewriteFirstFrame'>
): Response | undefined {
	const subprotocols = requestedSubprotocols(request);
	const data: SocketData = { relay: { ...relay, pending: [], subprotocols } };
	// Echo the first offered subprotocol back so the browser's handshake confirms it (ttyd offers `tty`).
	const headers = subprotocols?.[0] ? { 'Sec-WebSocket-Protocol': subprotocols[0] } : undefined;
	if (server.upgrade(request, { data, headers })) return undefined;
	return text(426, 'WebSocket upgrade failed');
}

/** The manager's own xterm is the only client; the ticket proves it, and its Origin must match. */
function terminalSocket(
	request: Request,
	url: URL,
	row: InstanceRow,
	host: string,
	server: InstanceServer
): Response | undefined {
	const isUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
	if (!isUpgrade || url.pathname !== TTYD_SOCKET_PATH) return text(404, 'Not found');
	const ticket = redeemTicket(url.searchParams.get(SOCKET_TICKET_PARAM) ?? '', {
		id: row.id,
		kind: 'socket',
		host
	});
	if (!ticket || request.headers.get('origin') !== ticket.managerOrigin) {
		return text(403, 'Forbidden');
	}
	const port = upstreamPort(row);
	if (port === null) return text(502, 'Instance not running');
	const query = new URLSearchParams(url.search);
	query.delete(SOCKET_TICKET_PARAM);
	const search = query.size ? `?${query}` : '';
	const token = row.surface_secret ? btoa(`${SURFACE_USER}:${row.surface_secret}`) : null;
	return upgrade(request, server, {
		upstreamWsUrl: `ws://127.0.0.1:${port}${url.pathname}${search}`,
		...(token && {
			upstreamHeaders: { authorization: `Basic ${token}` },
			rewriteFirstFrame: withTtydAuthToken(token)
		})
	});
}

/** Added, never replaced, so the upstream's own policy still applies alongside it. */
function harden(res: Response, session: Session, refresh: string | null): Response {
	const headers = new Headers(res.headers);
	headers.append('content-security-policy', `frame-ancestors 'self' ${session.managerOrigin}`);
	headers.set('cross-origin-resource-policy', 'same-origin');
	if (refresh) headers.append('set-cookie', refresh);
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** Same-origin, so the workbench's own `script-src 'self'` admits it with no CSP change. */
async function withBridge(res: Response): Promise<Response> {
	const html = await res.text();
	const tag = `<script src="${BRIDGE_PATH}"></script>`;
	const at = html.indexOf('</head>');
	const body = at === -1 ? html + tag : html.slice(0, at) + tag + html.slice(at);
	return new Response(body, {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers
	});
}

/**
 * Runs in the instance origin, which the container controls — so it is a convenience, not a
 * security boundary: the shell treats every message it posts as untrusted input.
 */
function bridgeScript(managerOrigin: string): string {
	return `(() => {
	const MANAGER = ${jsString(managerOrigin)};
	if (window.parent === window) return;
	let config = { tabShortcuts: false, tabCount: 0 };
	addEventListener('message', (e) => {
		if (e.source !== window.parent || e.origin !== MANAGER) return;
		const d = e.data;
		if (d && d.type === 'codebay:config') config = { tabShortcuts: d.tabShortcuts === true, tabCount: Number(d.tabCount) || 0 };
	});
	// Capture phase, so it lands before VS Code's own keybinding handlers.
	addEventListener('keydown', (e) => {
		if (!config.tabShortcuts || !e.altKey || e.ctrlKey || e.metaKey) return;
		const m = /^Digit([1-9])$/.exec(e.code);
		if (!m) return;
		const digit = Number(m[1]);
		if ((digit === 9 ? config.tabCount - 1 : digit - 1) >= config.tabCount) return;
		e.preventDefault();
		e.stopPropagation();
		window.parent.postMessage({ type: 'codebay:key', digit: m[1] }, MANAGER);
	}, true);
	window.parent.postMessage({ type: 'codebay:ready' }, MANAGER);
})();
`;
}

export async function handleInstanceRequest(
	request: Request,
	server: InstanceServer,
	id: string
): Promise<Response | undefined> {
	const url = new URL(request.url);
	const host = (request.headers.get('host') ?? '').toLowerCase();
	const row = getInstance(id);
	if (!row) return text(404, 'No such instance');

	if (url.pathname === ENTER_PATH) return enter(request, url, row, host);
	if (row.mode === 'terminal') return terminalSocket(request, url, row, host, server);

	// The session pins the exact Host it was issued for, which is what defeats DNS rebinding.
	const session = sessionFor(request, row, host);
	if (!session) return text(401, 'Open this instance from Codebay.');
	// Sibling ports and subdomains are same-site, so SameSite=Strict alone would still let another
	// instance's page send this cookie; only the editor's own documents may.
	const site = request.headers.get('sec-fetch-site');
	if (site && site !== 'same-origin' && site !== 'none') return text(403, 'Forbidden');

	const isUpgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
	if (isUpgrade && !originIs(request, host, true)) return text(403, 'Forbidden');
	// Only a fallback for browsers without Fetch Metadata: a same-origin POST under a
	// `no-referrer` policy legitimately sends `Origin: null`, so this can't run unconditionally.
	if (!site && !SAFE_METHODS.has(request.method) && !originIs(request, host, false)) {
		return text(403, 'Forbidden');
	}

	if (url.pathname === BRIDGE_PATH) {
		return new Response(bridgeScript(session.managerOrigin), {
			headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }
		});
	}

	const port = upstreamPort(row);
	if (port === null) return text(502, 'Instance not running');

	if (isUpgrade) {
		return upgrade(request, server, {
			upstreamWsUrl: `ws://127.0.0.1:${port}${url.pathname}${url.search}`,
			...(row.surface_secret && {
				upstreamHeaders: { cookie: `${CODE_SERVER_SESSION}=${row.surface_secret}` }
			})
		});
	}

	const refresh =
		Date.now() - session.issuedAt > SESSION_REFRESH_AFTER_MS
			? sessionSetCookie(row.id, encodeSession({ ...session, issuedAt: Date.now() }), secureCookies)
			: null;
	let res = await proxyHttp(request, port, url.pathname + url.search, {
		editHeaders: (headers) => upstreamHeaders(headers, row.surface_secret)
	});
	if (
		request.method === 'GET' &&
		url.pathname === '/' &&
		res.status === 200 &&
		res.headers.get('content-type')?.startsWith('text/html')
	) {
		res = await withBridge(res);
	}
	return harden(res, session, refresh);
}

function handlers(resolve: (request: Request) => string | null) {
	return {
		fetch(request: Request, server: InstanceServer) {
			const id = resolve(request);
			if (!id) return text(421, 'Misdirected Request');
			return handleInstanceRequest(request, server, id);
		},
		websocket: relayWebsocket<SocketData>()
	};
}

function serve(port: number, resolve: (request: Request) => string | null): InstanceServer {
	return Bun.serve<SocketData>({
		hostname: HOST,
		port,
		// Matches the manager's: Bun's 10s default would cut off slow editor requests.
		idleTimeout: 120,
		...handlers(resolve)
	});
}

/** False when the port can't be bound, so the caller can move the instance to another one. */
export function listenForInstance(id: string, port: number): boolean {
	const existing = listeners.get(id);
	if (existing?.port === port) {
		// A hot-reloaded module would otherwise leave the listener running the old handler.
		existing.reload(handlers(() => id));
		return true;
	}
	existing?.stop(true);
	listeners.delete(id);
	try {
		listeners.set(
			id,
			serve(port, () => id)
		);
		return true;
	} catch (err) {
		console.warn(
			`⚠ Could not listen on ${HOST}:${port} for instance ${id}:`,
			(err as Error).message
		);
		return false;
	}
}

export function stopListeningForInstance(id: string): void {
	listeners.get(id)?.stop(true);
	listeners.delete(id);
}

/** Host mode's single listener: the instance is whichever one the Host header names. */
export function listenHostMode(): void {
	if (!template || listeners.has('*')) return;
	const t = template;
	listeners.set(
		'*',
		serve(INSTANCE_PORT, (request) => idFromHost(t, request.headers.get('host') ?? ''))
	);
}

export function stopAllInstanceListeners(): void {
	for (const server of listeners.values()) server.stop(true);
	listeners.clear();
}
