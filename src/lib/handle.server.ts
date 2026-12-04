import { sequence, type Handle } from 'mochi-framework';
import { basicAuth } from './auth.server.ts';
import { FRAME_ANCESTORS } from './config.server.ts';
import { themeHandle } from './theme.server.ts';

/**
 * Only Codebay itself frames its documents (the IDE tabs embed `/p/:id/`), so every other origin is
 * refused unless the operator listed it in `CODEBAY_FRAME_ANCESTORS` (validated by `parseFrameAncestors`).
 */
export function createFrameGuard(extraAncestors: readonly string[]): Handle {
	const policy = ["frame-ancestors 'self'", ...extraAncestors].join(' ');
	return async ({ event, resolve }) => {
		const res = await resolve(event);
		// Appended, not set: browsers enforce every policy present, so a proxied container can't loosen this one.
		res.headers.append('Content-Security-Policy', policy);
		// XFO can't express a list, so it would contradict the CSP in old browsers that read XFO but not frame-ancestors.
		if (extraAncestors.length) res.headers.delete('X-Frame-Options');
		else res.headers.set('X-Frame-Options', 'SAMEORIGIN');
		return res;
	};
}

export const frameGuard = createFrameGuard(FRAME_ANCESTORS.sources);

/** `frameGuard` goes outermost so the gate's own 401/403 responses refuse framing too. */
export const appHandle = sequence(frameGuard, basicAuth, themeHandle);
