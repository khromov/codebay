/**
 * OSC 52 is how a program inside the container asks the *outer* terminal to put text on the host
 * clipboard — what tmux's `set-clipboard on` emits on copy. xterm.js ships no handler for it, so
 * every such write was silently dropped and copy out of an instance was impossible.
 */
export function decodeOsc52(data: string): string | null {
	const sep = data.indexOf(';');
	if (sep === -1) return null;
	const payload = data.slice(sep + 1).replace(/\s+/g, '');
	// `?` is a read request; answering it would hand the host clipboard to the container.
	if (payload === '' || payload === '?') return null;
	try {
		const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
		// A pasted ESC/C1 can end a bracketed paste early and run the rest in the terminal it lands in.
		return new TextDecoder().decode(bytes).replace(/(?![\t\n\r])\p{Cc}/gu, '');
	} catch {
		return null;
	}
}

/** Covers a tmux copy round-tripping after the release that triggered it (double-click waits 0.3s). */
export const OSC52_GESTURE_WINDOW_MS = 2000;

/**
 * The container can emit OSC 52 whenever it likes, so a write only reaches the host clipboard
 * shortly after the operator's own keypress or pointer release in that pane.
 */
export function createOsc52Gate(now: () => number = () => performance.now()) {
	let lastGestureAt = -Infinity;
	let pressedInside = false;
	const gesture = () => {
		lastGestureAt = now();
	};
	return {
		key: gesture,
		// Every press re-decides, so a press that was cancelled rather than released can't linger.
		pointerDown: (inside: boolean) => {
			pressedInside = inside;
		},
		// A tmux drag can end outside the pane, so the release counts by where its press began.
		pointerUp: () => {
			if (!pressedInside) return;
			pressedInside = false;
			gesture();
		},
		decode: (data: string) =>
			now() - lastGestureAt <= OSC52_GESTURE_WINDOW_MS ? decodeOsc52(data) : null
	};
}
