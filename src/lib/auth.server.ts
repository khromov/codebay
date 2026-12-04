import type { Handle } from 'mochi-framework';
import {
	BASIC_AUTH_PASSWORD,
	BASIC_AUTH_USERNAME,
	PUBLIC_ORIGIN,
	TRUSTED_ORIGINS
} from './config.server.ts';
import { timingSafeEqualStr } from './crypto.server.ts';
import { MCP_PATH } from './mcp-auth.server.ts';
import { PROXY_PREFIX } from './proxy.server.ts';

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

/** For the one GET with a side effect, which the mutating-method check never sees. */
export function hasCsrfHeader(request: Request): boolean {
	return request.headers.get(CSRF_HEADER) != null;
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

/** Opaque origins (a scheme-less config typo, an extension page) all serialise to `"null"`, so never match one. */
function originOf(value: string): string | null {
	try {
		const { origin } = new URL(value);
		return origin === 'null' ? null : origin;
	} catch {
		return null;
	}
}

/**
 * Behind a reverse proxy the Host header may be the upstream's, so the configured origins count too;
 * an absent Origin is a non-browser client unless Fetch Metadata says a browser sent it cross-origin.
 */
function formOriginOk(request: Request): boolean {
	const origin = request.headers.get('origin');
	if (origin == null) {
		const site = request.headers.get('sec-fetch-site');
		return site !== 'cross-site' && site !== 'same-site';
	}
	if (wsOriginOk(request)) return true;
	const sent = originOf(origin);
	return sent != null && [PUBLIC_ORIGIN, ...TRUSTED_ORIGINS].some((o) => originOf(o) === sent);
}

/** Logs because dev-mode Mochi has just called this production-only, and keeps Mochi's wording so the README's troubleshooting entry still applies. */
function formOriginRejected(request: Request): Response {
	const origin = JSON.stringify(request.headers.get('origin') ?? '<missing>');
	console.warn(
		`⚠ Refused a cross-site ${request.method} form submission from origin ${origin} — if that is where you load codebay, set PUBLIC_ORIGIN or TRUSTED_ORIGINS to it.`
	);
	return new Response(`Cross-site ${request.method} form submissions are forbidden`, {
		status: 403
	});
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
	return credentialsOk(request.headers.get('Authorization'));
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

	// Page form actions work without JS so can't send the header, and Mochi's origin check only
	// warns under MODE=development; the proxy is left alone for the same reason as above.
	if (
		MUTATING_METHODS.has(event.request.method) &&
		!path.startsWith('/api/') &&
		!path.startsWith(PROXY_PREFIX + '/') &&
		!formOriginOk(event.request)
	) {
		return formOriginRejected(event.request);
	}

	if (!BASIC_AUTH_PASSWORD) return resolve(event);
	if (credentialsOk(event.request.headers.get('Authorization'))) return resolve(event);
	return challenge();
};
