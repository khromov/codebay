import { describe, expect, test } from 'bun:test';
import {
	SESSION_TTL_MS,
	TICKET_TTL_MS,
	cookieValues,
	decodeSession,
	encodeSession,
	mintTicket,
	redeemTicket,
	sessionSetCookie,
	stripCapabilityCookies,
	type Session
} from './capability.server.ts';

const session: Session = {
	id: 'a',
	createdAt: 1,
	host: 'localhost:8003',
	managerOrigin: 'http://localhost:6969',
	issuedAt: Date.now()
};

describe('sessions', () => {
	test('round-trip', () => {
		expect(decodeSession(encodeSession(session))).toEqual(session);
	});

	test('a tampered payload is refused', () => {
		const [payload, sig] = encodeSession(session).split('.');
		const forged = Buffer.from(
			JSON.stringify(['a', 1, 'evil.test:8003', 'http://localhost:6969', session.issuedAt])
		).toString('base64url');
		expect(decodeSession(`${forged}.${sig}`)).toBeNull();
		expect(decodeSession(`${payload}.${sig}x`)).toBeNull();
		expect(decodeSession(payload!)).toBeNull();
		expect(decodeSession('')).toBeNull();
	});

	test('an expired or future-dated session is refused', () => {
		const old = encodeSession({ ...session, issuedAt: Date.now() - SESSION_TTL_MS - 1 });
		expect(decodeSession(old)).toBeNull();
		const future = encodeSession({ ...session, issuedAt: Date.now() + 60_000 });
		expect(decodeSession(future)).toBeNull();
	});

	test('the cookie is HttpOnly and SameSite=Strict, and Secure only when asked', () => {
		const c = sessionSetCookie('a', 'v', false);
		expect(c).toContain('HttpOnly');
		expect(c).toContain('SameSite=Strict');
		expect(c).not.toContain('Secure');
		expect(sessionSetCookie('a', 'v', true)).toContain('; Secure');
	});
});

describe('tickets', () => {
	const fields = {
		id: 'a',
		kind: 'frame' as const,
		host: 'localhost:8003',
		managerOrigin: 'http://localhost:6969'
	};

	test('redeem once', () => {
		const t = mintTicket(fields);
		expect(redeemTicket(t, fields)?.managerOrigin).toBe('http://localhost:6969');
		expect(redeemTicket(t, fields)).toBeNull();
	});

	test('a mismatched redemption is refused, and burns the ticket', () => {
		for (const wrong of [{ id: 'b' }, { kind: 'socket' as const }, { host: 'evil.test:8003' }]) {
			const t = mintTicket(fields);
			expect(redeemTicket(t, { ...fields, ...wrong })).toBeNull();
			expect(redeemTicket(t, fields)).toBeNull();
		}
	});

	test('an expired ticket is refused', () => {
		const now = Date.now();
		const t = mintTicket(fields, now);
		expect(redeemTicket(t, fields, now + TICKET_TTL_MS)).toBeNull();
	});

	test('an unknown ticket is refused', () => {
		expect(redeemTicket('nope', fields)).toBeNull();
	});
});

describe('cookie handling', () => {
	test('every value under the name is returned, so a planted decoy cannot shadow the real one', () => {
		expect(
			cookieValues('codebay_cap_a=decoy; theme=dark; codebay_cap_a=real', 'codebay_cap_a')
		).toEqual(['decoy', 'real']);
		expect(cookieValues(null, 'codebay_cap_a')).toEqual([]);
	});

	test('capability cookies, any instance’s, never reach upstream', () => {
		expect(stripCapabilityCookies('codebay_cap_a=1; theme=dark; codebay_cap_b=2; x=y')).toBe(
			'theme=dark; x=y'
		);
		expect(stripCapabilityCookies('codebay_cap_a=1')).toBeNull();
		expect(stripCapabilityCookies(null)).toBeNull();
	});
});
