import type { Server } from 'bun';
import type { Handle } from 'mochi-framework';
import { BASIC_AUTH_PASSWORD, BASIC_AUTH_USERNAME, isLoopbackHost } from './config.server.ts';
import { timingSafeEqualStr } from './crypto.server.ts';
import { MCP_PATH } from './mcp-auth.server.ts';

const REALM = 'Codebay';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * A cross-origin page can't set this without a CORS preflight this server never answers.
 * Basic Auth alone wouldn't stop CSRF — browsers auto-attach cached credentials.
 */
const CSRF_HEADER = 'x-codebay-request';

function challenge(): Response {
	return new Response('Authentication required', {
		status: 401,
		headers: { 'WWW-Authenticate': `Basic realm="${REALM}", charset="UTF-8"` }
	});
}

function csrfRejected(): Response {
	return new Response('Forbidden', { status: 403 });
}

function tooManyAttempts(waitMs: number): Response {
	return new Response('Too many failed sign-in attempts — try again later.', {
		status: 429,
		headers: { 'Retry-After': String(Math.ceil(waitMs / 1000)) }
	});
}

/** Distinct wrong credentials, so a stale one an open tab keeps replaying counts only once. */
const MAX_GUESSES = 10;
const BASE_LOCKOUT_MS = 60_000;
const MAX_LOCKOUT_MS = 60 * 60_000;
/** Bounds memory against a flood of source addresses. */
const MAX_TRACKED = 10_000;

interface Strikes {
	guesses: Set<number | bigint>;
	lockouts: number;
	lockedUntil: number;
	lastSeen: number;
}

type AuthGlobals = typeof globalThis & {
	__codebayAuthStrikes?: Map<string, Strikes>;
	__codebayServer?: Server<undefined>;
};
const g = globalThis as AuthGlobals;
const strikes = (g.__codebayAuthStrikes ??= new Map());

/** `Mochi.ws` upgrade callbacks get no server handle, and the client's address only comes from one. */
export function pinServer(server: Server<undefined>): void {
	g.__codebayServer = server;
}

/** Collapses an IPv6 address to its /64, which one host can otherwise rotate through freely. */
function prefix64(address: string): string {
	const [head, tail] = address.split('::');
	const groups = head ? head.split(':') : [];
	if (tail !== undefined) {
		const rest = tail ? tail.split(':') : [];
		groups.push(...Array<string>(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest);
	}
	return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Null exempts the request: a local reverse proxy or tunnel funnels every client through
 * loopback, where one attacker's lockout would shut the owner out too.
 */
function clientKey(request: Request, server = g.__codebayServer): string | null {
	const address = server?.requestIP(request)?.address.replace(/^::ffff:/, '');
	if (!address || isLoopbackHost(address)) return null;
	return address.includes(':') ? prefix64(address) : address;
}

function lockoutRemaining(key: string | null): number {
	if (key == null) return 0;
	return Math.max(0, (strikes.get(key)?.lockedUntil ?? 0) - Date.now());
}

const forgettable = (s: Strikes, now: number) =>
	now - Math.max(s.lastSeen, s.lockedUntil) > MAX_LOCKOUT_MS;

function recordFailure(key: string, header: string): void {
	const now = Date.now();
	let s = strikes.get(key);
	if (s && forgettable(s, now)) {
		strikes.delete(key);
		s = undefined;
	}
	if (!s) {
		if (strikes.size >= MAX_TRACKED) {
			for (const [k, v] of strikes) if (forgettable(v, now)) strikes.delete(k);
		}
		if (strikes.size >= MAX_TRACKED) strikes.delete(strikes.keys().next().value!);
		s = { guesses: new Set(), lockouts: 0, lockedUntil: 0, lastSeen: now };
		strikes.set(key, s);
	}
	s.lastSeen = now;
	s.guesses.add(Bun.hash(header));
	if (s.guesses.size < MAX_GUESSES) return;
	s.guesses.clear();
	const lockout = Math.min(BASE_LOCKOUT_MS * 2 ** s.lockouts++, MAX_LOCKOUT_MS);
	s.lockedUntil = now + lockout;
	console.warn(`⚠ ${MAX_GUESSES} failed sign-ins from ${key} — locked out for ${lockout / 1000}s.`);
}

/** Callers check the lockout first, so a locked-out client learns nothing from another guess. */
function verify(request: Request, key: string | null): boolean {
	const header = request.headers.get('Authorization');
	if (credentialsOk(header)) return true;
	// Only a Basic header is a password guess; a proxied app's own Bearer token isn't.
	if (key != null && header?.startsWith('Basic ')) recordFailure(key, header);
	return false;
}

/**
 * WS handshakes are GETs that slip past the CSRF check, and browsers attach cached
 * credentials cross-origin without a preflight. A missing Origin means a non-browser client.
 */
function wsOriginOk(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (origin == null) return true;
	try {
		return new URL(origin).host === request.headers.get('host');
	} catch {
		return false;
	}
}

/**
 * Paths that authenticate with their own token instead of the app password: exempt from Basic
 * Auth and the CSRF check (their clients can't carry either), and from the request log, since
 * every hit carries that token.
 */
export function tokenAuthenticated(pathname: string): boolean {
	return pathname.startsWith('/api/bridge/') || pathname === MCP_PATH;
}

/** `Mochi.ws` routes are dispatched by Bun directly and never reach `basicAuth`. */
export function wsUpgradeAllowed(request: Request): boolean {
	if (!wsOriginOk(request)) return false;
	if (!BASIC_AUTH_PASSWORD) return true;
	const key = clientKey(request);
	return lockoutRemaining(key) === 0 && verify(request, key);
}

function credentialsOk(header: string | null): boolean {
	if (!header?.startsWith('Basic ')) return false;
	let decoded: string;
	try {
		decoded = atob(header.slice(6).trim());
	} catch {
		return false;
	}
	const sep = decoded.indexOf(':');
	if (sep === -1) return false;
	const user = decoded.slice(0, sep);
	const pass = decoded.slice(sep + 1);
	// Both halves must always run — an `&&` short-circuit would leak which one failed by timing.
	const userOk = timingSafeEqualStr(user, BASIC_AUTH_USERNAME);
	const passOk = timingSafeEqualStr(pass, BASIC_AUTH_PASSWORD);
	return userOk && passOk;
}

/**
 * The CSRF guard runs even with no password set: on an unauthenticated localhost
 * server it's the only thing between a malicious page and the destructive endpoints.
 */
export const basicAuth: Handle = async ({ event, resolve }) => {
	const path = new URL(event.request.url).pathname;

	if (tokenAuthenticated(path)) return resolve(event);

	// Covers the `/p/:id/*` proxy relay only; `Mochi.ws` routes call `wsUpgradeAllowed` themselves.
	if (
		event.request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
		!wsOriginOk(event.request)
	) {
		return csrfRejected();
	}

	// Scoped to /api/ so it never touches the request shapes code-server itself generates.
	if (
		path.startsWith('/api/') &&
		MUTATING_METHODS.has(event.request.method) &&
		event.request.headers.get(CSRF_HEADER) == null
	) {
		return csrfRejected();
	}

	if (!BASIC_AUTH_PASSWORD) return resolve(event);
	const key = clientKey(event.request, event.server);
	const wait = lockoutRemaining(key);
	if (wait > 0) return tooManyAttempts(wait);
	return verify(event.request, key) ? resolve(event) : challenge();
};
