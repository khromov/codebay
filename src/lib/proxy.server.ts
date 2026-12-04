import type { ServerWebSocket, WebSocketHandler } from 'bun';

type Frame = string | Buffer;

/** The cast gets past the DOM `send` overload's strict typing. */
function sendFrame(socket: { send: (data: never) => unknown }, frame: Frame): void {
	socket.send(frame as never);
}

/** Only 1000 and 3000–4999 may be passed to `.close()`; anything else throws. */
function safeClose(
	ws: { close: (code?: number, reason?: string) => void },
	code: number,
	reason: string
): void {
	try {
		if (code === 1000 || (code >= 3000 && code <= 4999)) ws.close(code, reason);
		else ws.close();
	} catch {
		/* already closed */
	}
}

export interface RelayState {
	upstreamWsUrl: string;
	/** Sent on the upstream handshake, e.g. the surface's own credential. */
	upstreamHeaders?: Record<string, string>;
	/** Rewrites the browser's first frame before it goes upstream; ttyd's carries its auth token. */
	rewriteFirstFrame?: (frame: Frame) => Frame;
	client?: WebSocket;
	/** Frames received from the browser before the upstream socket is open. */
	pending: Frame[];
	firstFrameSeen?: boolean;
	/** The client's requested subprotocols, forwarded upstream — ttyd requires its `tty` one. */
	subprotocols?: string[];
}

export interface UpstreamOptions {
	/** Applied after the browser's headers are copied, so it can set or delete anything. */
	editHeaders?: (headers: Headers) => void;
}

export async function proxyHttp(
	request: Request,
	port: number,
	pathAndSearch: string,
	opts: UpstreamOptions = {}
): Promise<Response> {
	const headers = new Headers(request.headers);
	headers.set('host', `127.0.0.1:${port}`);
	headers.delete('accept-encoding'); // ask for an unencoded body so we can stream it verbatim
	opts.editHeaders?.(headers);
	const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
	let upstream: Response;
	try {
		upstream = await fetch(`http://127.0.0.1:${port}${pathAndSearch}`, {
			method: request.method,
			headers,
			body: hasBody ? request.body : undefined,
			redirect: 'manual',
			// @ts-expect-error Bun streams request bodies with duplex: 'half'.
			duplex: 'half'
		});
	} catch (err) {
		// Usually just the served surface not having bound its port yet; letting it escape would
		// render a 500 stack trace inside the IDE iframe.
		console.warn(
			`[proxy] upstream 127.0.0.1:${port}${pathAndSearch} unreachable:`,
			(err as Error).message
		);
		return new Response('The instance is not accepting connections yet', {
			status: 503,
			headers: { 'retry-after': '1', 'cache-control': 'no-store' }
		});
	}

	const resHeaders = new Headers(upstream.headers);
	resHeaders.delete('content-encoding'); // body is already decoded by fetch
	resHeaders.delete('transfer-encoding'); // Bun re-frames the streamed body
	resHeaders.delete('content-length'); // may not match after re-framing; let Bun set it
	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: resHeaders
	});
}

export function requestedSubprotocols(request: Request): string[] | undefined {
	const requested = request.headers.get('sec-websocket-protocol');
	return requested
		? requested
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean)
		: undefined;
}

/** `T` carries the relay state under `relay`, beside whatever else the owning server tracks. */
export function relayWebsocket<T extends { relay: RelayState }>(): WebSocketHandler<T> {
	return {
		open(ws: ServerWebSocket<T>) {
			const state = ws.data.relay;
			const init: { protocols?: string[]; headers?: Record<string, string> } = {};
			if (state.subprotocols) init.protocols = state.subprotocols;
			if (state.upstreamHeaders) init.headers = state.upstreamHeaders;
			// Bun's client takes headers in its options bag, which the DOM typing doesn't model.
			const client = new WebSocket(state.upstreamWsUrl, init as unknown as string[]);
			client.binaryType = 'arraybuffer';
			state.client = client;

			client.onopen = () => {
				for (const frame of state.pending) sendFrame(client, frame);
				state.pending = [];
			};
			client.onmessage = (e) => {
				try {
					ws.send(e.data);
				} catch {
					/* browser socket closed */
				}
			};
			client.onclose = (e) => safeClose(ws, e.code, e.reason);
			client.onerror = () => safeClose(ws, 1011, 'upstream error');
		},
		message(ws: ServerWebSocket<T>, message) {
			const state = ws.data.relay;
			let frame: Frame = message;
			if (!state.firstFrameSeen) {
				state.firstFrameSeen = true;
				if (state.rewriteFirstFrame) frame = state.rewriteFirstFrame(frame);
			}
			if (state.client && state.client.readyState === WebSocket.OPEN)
				sendFrame(state.client, frame);
			else state.pending.push(frame);
		},
		close(ws: ServerWebSocket<T>) {
			// `client` is always set in open() before any close is relayed.
			const client = ws.data.relay.client;
			if (client) safeClose(client, 1000, '');
		}
	};
}
