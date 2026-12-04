import { describe, expect, test } from 'bun:test';
import { parseFrameMessage } from './frame-bridge.ts';

describe('frame messages', () => {
	test('accepts the two message shapes the bridge sends', () => {
		expect(parseFrameMessage({ type: 'codebay:ready' })).toEqual({ type: 'codebay:ready' });
		expect(parseFrameMessage({ type: 'codebay:key', digit: '3' })).toEqual({
			type: 'codebay:key',
			digit: '3'
		});
	});

	test('rejects anything else a container might post', () => {
		for (const bad of [
			null,
			'codebay:ready',
			{ type: 'codebay:key', digit: '0' },
			{ type: 'codebay:key', digit: '10' },
			{ type: 'codebay:key', digit: 3 },
			{ type: 'codebay:navigate', url: '/settings' },
			{ type: 'codebay:config', tabShortcuts: true }
		]) {
			expect(parseFrameMessage(bad)).toBeNull();
		}
	});
});
