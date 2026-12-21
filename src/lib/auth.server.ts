import { isIP } from 'node:net';
import type { Handle } from 'mochi-framework';
import {
	BASIC_AUTH_PASSWORD,
	BASIC_AUTH_USERNAME,
	PUBLIC_ORIGIN,
	TRUSTED_ORIGINS
} from './config.server.ts';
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

function hostRejected(): Response {
	return new Response(
		'Forbidden: unrecognised Host. Set PUBLIC_ORIGIN or TRUSTED_ORIGINS to the address you open codebay at.',
		{ status: 403 }
	);
}

function hostnameOf(url: string): string | null {
	try {
		return new URL(url).hostname;
	} catch {
		return null;
	}
}

/**
 * DNS rebinding points a hostile page's own hostname at this server, so Origin==Host proves
 * nothing; an IP literal or a `localhost` name never resolves through the attacker's DNS.
 */
function hostAllowed(request: Request): boolean {
	const host = request.headers.get('host');
	// Bun 400s an HTTP/1.1 request with no Host, so only a raw HTTP/1.0 client — never a browser — gets here.
	if (host == null) return true;
	const name = hostnameOf(`http://${host}`);
	if (name == null) return false;
	if (isIP(name.replace(/^\[(.*)\]$/, '$1')) !== 0) return true;
	if (name === 'localhost' || name.endsWith('.localhost')) return true;
	return [PUBLIC_ORIGIN, ...TRUSTED_ORIGINS].some((origin) => hostnameOf(origin) === name);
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
	if (!BASIC_AUTH_PASSWORD) return hostAllowed(request);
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
 * The CSRF guard runs even with no password set, and the Host check only then: on an unauthenticated
 * localhost server they're the only thing between a malicious page and the destructive endpoints.
 */
export const basicAuth: Handle = async ({ event, resolve }) => {
	const path = new URL(event.request.url).pathname;

	if (tokenAuthenticated(path)) return resolve(event);

	// A password already defeats rebinding — browsers never replay Basic credentials to a new hostname.
	if (!BASIC_AUTH_PASSWORD && !hostAllowed(event.request)) return hostRejected();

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
	if (credentialsOk(event.request.headers.get('Authorization'))) return resolve(event);
	return challenge();
};
