import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import {
	deleteInstanceRow,
	insertInstance,
	updateInstance,
	type InstanceRow
} from './db.server.ts';
import { clearAttention, setAttention } from './bridge.server.ts';
import { reconcileSettled, triggerReconcile } from './instances.server.ts';
import { routes } from '../routes.ts';

const g = globalThis as unknown as {
	__codebayDocker?: Promise<unknown>;
	__codebayHub?: { sockets: Set<unknown> };
};

const seeded: string[] = [];
afterEach(async () => {
	for (const id of seeded.splice(0)) {
		clearAttention(id);
		deleteInstanceRow(id);
	}
	// Drained while the stub is still in place, so no reconcile reaches for a real daemon.
	await reconcileSettled();
	g.__codebayDocker = undefined;
});

let seq = 0;
function seed(overrides: Partial<InstanceRow> = {}): InstanceRow {
	const row: InstanceRow = {
		id: `bridge-${++seq}`,
		name: `bridge-${seq}`,
		source_path: '/src',
		workspace_path: '/ws',
		host_port: 8900 + seq,
		container_id: `bridge-container-${seq}`,
		remote_workspace_folder: '/workspace',
		// Stopped, and inspected as stopped, so no reconcile starts a health monitor for it.
		status: 'stopped',
		error: null,
		created_at: Date.now(),
		bridge_token: 'secret-token',
		remote_user: 'node',
		image_source: 'local',
		avatar: null,
		mode: 'ide',
		terminal_split: 0,
		config_migrated: 1,
		origin_port: null,
		surface_secret: null,
		...overrides
	};
	insertInstance(row);
	seeded.push(row.id);
	return row;
}

/** Counts `docker inspect`s of one container, each taking a daemon-ish round trip. */
function fakeDocker(containerId: string) {
	const calls = { inspects: 0 };
	g.__codebayDocker = Promise.resolve({
		getContainer: (id: string) => ({
			inspect: async () => {
				if (id === containerId) calls.inspects++;
				await Bun.sleep(20);
				return { State: { Running: false } };
			}
		})
	});
	return calls;
}

describe('attention reconcile', () => {
	const frames: { type: string; data: unknown }[] = [];
	const socket = { send: (frame: string) => frames.push(JSON.parse(frame)) };
	beforeAll(() => g.__codebayHub!.sockets.add(socket));
	afterAll(() => g.__codebayHub!.sockets.delete(socket));

	function lastListed(id: string) {
		const lists = frames.filter((f) => f.type === 'instances');
		const list = lists.at(-1)!.data as { id: string; name: string; attention: string | null }[];
		return list.find((i) => i.id === id);
	}

	async function freshStart(): Promise<{ row: InstanceRow; calls: { inspects: number } }> {
		const row = seed();
		const calls = fakeDocker(row.container_id!);
		// A pass another test file left queued may run against this stub, so count from after it.
		await reconcileSettled();
		calls.inspects = 0;
		frames.length = 0;
		return { row, calls };
	}

	test('a burst of alternating signals coalesces instead of reconciling once per flip', async () => {
		const { row, calls } = await freshStart();

		const quiet = spyOn(console, 'log').mockImplementation(() => {});
		try {
			for (let i = 0; i < 50; i++) setAttention(row.id, i % 2 ? 'waiting' : 'done');
		} finally {
			quiet.mockRestore();
		}
		await reconcileSettled();

		// The run the first flip started, plus one trailing run for the other 49.
		expect(calls.inspects).toBe(2);
		expect(lastListed(row.id)?.attention).toBe('waiting');
	});

	test('a change landing mid-reconcile is still broadcast by the trailing run', async () => {
		const { row } = await freshStart();

		// The first run has already read its rows by the time the rename lands.
		triggerReconcile();
		updateInstance(row.id, { name: 'renamed-mid-run' });
		triggerReconcile();
		await reconcileSettled();

		expect(lastListed(row.id)?.name).toBe('renamed-mid-run');
	});

	test('a lone signal reconciles straight away, without waiting out the gap', async () => {
		const { row, calls } = await freshStart();

		const started = Date.now();
		setAttention(row.id, 'done');
		await reconcileSettled();

		expect(Date.now() - started).toBeLessThan(250);
		expect(calls.inspects).toBe(1);
		expect(lastListed(row.id)?.attention).toBe('done');
	});
});

describe('/api/bridge/attention logging', () => {
	const route = (routes as Record<string, unknown>)['/api/bridge/attention'] as {
		handler: (event: { request: Request; method: string; url: URL }) => Promise<Response>;
	};

	function call(query: string, token?: string): Promise<Response> {
		const url = new URL(`http://localhost:6969/api/bridge/attention?${query}`);
		const headers = new Headers(token ? { 'X-Bridge-Token': token } : {});
		return route.handler({
			request: new Request(url, { method: 'POST', headers }),
			method: 'POST',
			url
		});
	}

	function captureConsole() {
		const lines: string[] = [];
		const spies = (['log', 'warn', 'error', 'info'] as const).map((m) =>
			spyOn(console, m).mockImplementation((...args: unknown[]) => {
				lines.push(args.map(String).join(' '));
			})
		);
		return { lines, restore: () => spies.forEach((s) => s.mockRestore()) };
	}

	// Percent-decoded by searchParams: a newline that would forge a log line, and a terminal escape.
	const forged = encodeURIComponent('x\n[bridge] accepted id=forged\u001b[2J');

	test('an unauthenticated request cannot write control characters into the log', async () => {
		const out = captureConsole();
		try {
			const res = await call(`id=${forged}&state=${forged}`, 'wrong');
			expect(res.status).toBe(403);
		} finally {
			out.restore();
		}
		for (const line of out.lines) {
			expect(line).not.toContain('\n');
			expect(line).not.toContain('\u001b');
			expect(line).not.toContain('forged');
		}
	});

	test('a valid token with a junk state logs only the resolved state', async () => {
		const row = seed();
		fakeDocker(row.container_id!);
		const out = captureConsole();
		try {
			const res = await call(`id=${row.id}&state=${forged}`, 'secret-token');
			expect(res.status).toBe(200);
		} finally {
			out.restore();
		}
		expect(out.lines.join('\n')).toContain(`[bridge] accepted id=${row.id} → attention=cleared`);
		for (const line of out.lines) {
			expect(line).not.toContain('\u001b');
			expect(line).not.toContain('forged');
		}
	});
});
