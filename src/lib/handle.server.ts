import { sequence, type Handle } from 'mochi-framework';
import { basicAuth } from './auth.server.ts';
import { themeHandle } from './theme.server.ts';

/** Only Codebay itself ever frames its documents (the IDE tabs embed `/p/:id/`), so every other origin is refused. */
export const frameGuard: Handle = async ({ event, resolve }) => {
	const res = await resolve(event);
	// Appended, not set: browsers enforce every policy present, so a proxied container can't loosen this one.
	res.headers.append('Content-Security-Policy', "frame-ancestors 'self'");
	res.headers.set('X-Frame-Options', 'SAMEORIGIN');
	return res;
};

/** `frameGuard` goes outermost so the gate's own 401/403 responses refuse framing too. */
export const appHandle = sequence(frameGuard, basicAuth, themeHandle);
