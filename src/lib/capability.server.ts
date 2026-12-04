import { createHmac, randomBytes } from 'node:crypto';
import { timingSafeEqualStr } from './crypto.server.ts';

/** Long enough for an iframe to start loading, short enough that a leaked URL is worthless. */
export const TICKET_TTL_MS = 60_000;

/** Signed rather than stored so sessions survive a restart; this only bounds a stolen value's life. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Re-issued after a day so an editor left open for weeks never hits the expiry mid-session. */
export const SESSION_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

/** Every cookie with this prefix is the manager's, and is stripped before anything reaches a container. */
export const CAPABILITY_COOKIE_PREFIX = 'codebay_cap_';

export const sessionCookieName = (id: string): string => `${CAPABILITY_COOKIE_PREFIX}${id}`;

/** `frame` opens the editor in an iframe; `socket` is the manager's own xterm reaching ttyd. */
export type TicketKind = 'frame' | 'socket';

export interface Ticket {
	id: string;
	kind: TicketKind;
	/** The exact `Host` the instance origin must be reached at. */
	host: string;
	/** The origin that asked for the ticket, and so the only one allowed to frame or dial it. */
	managerOrigin: string;
	expires: number;
}

export interface Session {
	id: string;
	/** The row's creation time, so a session can't outlive the instance it was issued for. */
	createdAt: number;
	host: string;
	managerOrigin: string;
	issuedAt: number;
}

// Pinned so dev-mode hot reload doesn't drop tickets that are mid-redemption.
const globalForTickets = globalThis as unknown as { __codebayTickets?: Map<string, Ticket> };
const tickets: Map<string, Ticket> = (globalForTickets.__codebayTickets ??= new Map());

export function mintTicket(fields: Omit<Ticket, 'expires'>, now = Date.now()): string {
	for (const [key, t] of tickets) if (t.expires <= now) tickets.delete(key);
	const ticket = randomBytes(32).toString('base64url');
	tickets.set(ticket, { ...fields, expires: now + TICKET_TTL_MS });
	return ticket;
}

/** Single use: a ticket is spent by any redemption attempt that names it, matching or not. */
export function redeemTicket(
	ticket: string,
	expect: { id: string; kind: TicketKind; host: string },
	now = Date.now()
): Ticket | null {
	const t = tickets.get(ticket);
	if (!t) return null;
	tickets.delete(ticket);
	if (t.expires <= now) return null;
	if (t.id !== expect.id || t.kind !== expect.kind || t.host !== expect.host) return null;
	return t;
}

/** Derived from MOCHI_KEY, which `ensureMochiKey` persists, so sessions survive a manager restart. */
let cachedKey: { source: string; key: Buffer } | null = null;
const fallbackKey = randomBytes(32).toString('base64url');

function sessionKey(): Buffer {
	const source = process.env.MOCHI_KEY?.trim() || fallbackKey;
	if (cachedKey?.source !== source) {
		cachedKey = {
			source,
			key: createHmac('sha256', source).update('codebay:instance-session:v1').digest()
		};
	}
	return cachedKey.key;
}

function sign(payload: string): string {
	return createHmac('sha256', sessionKey()).update(payload).digest('base64url');
}

export function encodeSession(session: Session): string {
	const payload = Buffer.from(
		JSON.stringify([
			session.id,
			session.createdAt,
			session.host,
			session.managerOrigin,
			session.issuedAt
		])
	).toString('base64url');
	return `${payload}.${sign(payload)}`;
}

export function decodeSession(value: string, now = Date.now()): Session | null {
	const dot = value.indexOf('.');
	if (dot <= 0) return null;
	const payload = value.slice(0, dot);
	if (!timingSafeEqualStr(value.slice(dot + 1), sign(payload))) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length !== 5) return null;
	const [id, createdAt, host, managerOrigin, issuedAt] = parsed;
	if (
		typeof id !== 'string' ||
		typeof createdAt !== 'number' ||
		typeof host !== 'string' ||
		typeof managerOrigin !== 'string' ||
		typeof issuedAt !== 'number'
	) {
		return null;
	}
	if (issuedAt > now || now - issuedAt > SESSION_TTL_MS) return null;
	return { id, createdAt, host, managerOrigin, issuedAt };
}

/** Every value under `name`, since a sibling origin on the same host can plant a decoy beside the real one. */
export function cookieValues(header: string | null, name: string): string[] {
	if (!header) return [];
	const out: string[] = [];
	for (const part of header.split(';')) {
		const eq = part.indexOf('=');
		if (eq === -1) continue;
		if (part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim());
	}
	return out;
}

/** Drops the manager's own cookies so no container ever sees a capability, its own or a sibling's. */
export function stripCapabilityCookies(header: string | null): string | null {
	if (!header) return null;
	const kept = header
		.split(';')
		.map((p) => p.trim())
		.filter((p) => p && !p.startsWith(CAPABILITY_COOKIE_PREFIX));
	return kept.length ? kept.join('; ') : null;
}

/**
 * A browser-session cookie: on a port-mode host every instance's cookie rides every request to
 * every port, so letting them persist would grow that header with each instance ever opened.
 */
export function sessionSetCookie(id: string, value: string, secure: boolean): string {
	return (
		`${sessionCookieName(id)}=${value}; Path=/; HttpOnly; SameSite=Strict` +
		(secure ? '; Secure' : '')
	);
}

/** Cookies are scoped by host, not port, so the manager can expire a deleted instance's cookie itself. */
export function sessionClearCookie(id: string): string {
	return `${sessionCookieName(id)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}
