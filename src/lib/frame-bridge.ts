/**
 * The only channel between the shell and an editor iframe now that the two are cross-origin.
 * Messages from a frame are untrusted: the container controls that origin, so each one is validated.
 */

export const ENTER_PATH = '/__codebay/enter';
export const BRIDGE_PATH = '/__codebay/bridge.js';

export interface FrameConfig {
	type: 'codebay:config';
	tabShortcuts: boolean;
	tabCount: number;
}

export type FrameMessage = { type: 'codebay:ready' } | { type: 'codebay:key'; digit: string };

export function parseFrameMessage(data: unknown): FrameMessage | null {
	if (typeof data !== 'object' || data === null) return null;
	const msg = data as { type?: unknown; digit?: unknown };
	if (msg.type === 'codebay:ready') return { type: 'codebay:ready' };
	if (msg.type === 'codebay:key' && typeof msg.digit === 'string' && /^[1-9]$/.test(msg.digit)) {
		return { type: 'codebay:key', digit: msg.digit };
	}
	return null;
}
