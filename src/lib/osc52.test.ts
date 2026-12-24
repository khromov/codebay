import { describe, expect, test } from 'bun:test';
import { createOsc52Gate, decodeOsc52, OSC52_GESTURE_WINDOW_MS } from './osc52.ts';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

describe('decodeOsc52', () => {
	test('decodes the clipboard selection tmux sends', () => {
		expect(decodeOsc52(`c;${b64('hello from tmux')}`)).toBe('hello from tmux');
	});

	test('accepts any selection target, not just c', () => {
		expect(decodeOsc52(`p;${b64('primary')}`)).toBe('primary');
		expect(decodeOsc52(`;${b64('default')}`)).toBe('default');
	});

	test('round-trips multi-line and non-ASCII payloads', () => {
		const text = 'line one\nline twö — ✓\n';
		expect(decodeOsc52(`c;${b64(text)}`)).toBe(text);
	});

	test('tolerates base64 split across the sequence', () => {
		expect(decodeOsc52(`c;${b64('wrapped')}\n \t`)).toBe('wrapped');
	});

	test('refuses a read request so the host clipboard never leaks into the container', () => {
		expect(decodeOsc52('c;?')).toBeNull();
	});

	test('drops control characters that could break out of a bracketed paste', () => {
		expect(decodeOsc52(`c;${b64('echo hi\x1b[201~\x9b201~\x07\ttab\r\n')}`)).toBe(
			'echo hi[201~201~\ttab\r\n'
		);
	});

	test('returns null for malformed input rather than throwing', () => {
		expect(decodeOsc52('c;not base64!!')).toBeNull();
		expect(decodeOsc52('no-separator')).toBeNull();
		expect(decodeOsc52('c;')).toBeNull();
	});
});

describe('createOsc52Gate', () => {
	const write = `c;${b64('from the container')}`;

	test('refuses a write the operator did nothing to cause', () => {
		const gate = createOsc52Gate(() => 10_000);
		expect(gate.decode(write)).toBeNull();
	});

	test('allows a write just after a keypress, then closes again', () => {
		let t = 0;
		const gate = createOsc52Gate(() => t);
		gate.key();
		t = OSC52_GESTURE_WINDOW_MS;
		expect(gate.decode(write)).toBe('from the container');
		t = OSC52_GESTURE_WINDOW_MS + 1;
		expect(gate.decode(write)).toBeNull();
	});

	test('opens on the release of a press that began in the pane, wherever it ends', () => {
		const gate = createOsc52Gate(() => 0);
		gate.pointerDown(true);
		expect(gate.decode(write)).toBeNull();
		gate.pointerUp();
		expect(gate.decode(write)).toBe('from the container');
	});

	test('ignores a release whose press began elsewhere, even after a cancelled press here', () => {
		const gate = createOsc52Gate(() => 0);
		gate.pointerDown(true);
		gate.pointerDown(false);
		gate.pointerUp();
		expect(gate.decode(write)).toBeNull();
	});
});
