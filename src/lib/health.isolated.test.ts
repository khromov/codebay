import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import {
	deleteInstanceRow,
	getInstance,
	insertInstance,
	updateInstance,
	type InstanceRow
} from './db.server.ts';
import {
	currentHealthSnapshots,
	nextProbeDelay,
	probeNow,
	relaunchesSettled,
	stopHealthMonitor,
	surfaceAccessible,
	syncHealthMonitors
} from './health.server.ts';
import { listInstances } from './instances.server.ts';
import { stopLogCapture } from './log-capture.server.ts';
import type { InstanceHealth } from '../types.ts';

function health(overrides: Partial<InstanceHealth>): InstanceHealth {
	return {
		containerRunning: true,
		codeServerAccessible: false,
		injections: [],
		openPorts: [],
		checkedAt: 0,
		...overrides
	};
}

describe('nextProbeDelay', () => {
	test('probes fast while code-server has never answered', () => {
		expect(nextProbeDelay(health({}), false, 0)).toBe(1000);
		expect(nextProbeDelay(health({}), false, 119_000)).toBe(1000);
	});

	test('drops to the slow cadence once code-server has answered', () => {
		expect(nextProbeDelay(health({ codeServerAccessible: true }), true, 5_000)).toBe(5000);
		// A later outage stays slow — the fast phase is only for first boot, not incident polling.
		expect(nextProbeDelay(health({}), true, 5_000)).toBe(5000);
	});

	test('gives up on the fast cadence after the window cap', () => {
		expect(nextProbeDelay(health({}), false, 120_000)).toBe(5000);
	});

	test('never probes fast while the container is down', () => {
		expect(nextProbeDelay(health({ containerRunning: false }), false, 0)).toBe(5000);
	});
});

describe('surfaceAccessible', () => {
	test('treats a redirect as an answer without following it to another host', async () => {
		let sinkHits = 0;
		const sink = Bun.serve({
			port: 0,
			fetch() {
				sinkHits++;
				return new Response('ok');
			}
		});
		const surface = Bun.serve({
			port: 0,
			fetch: () => Response.redirect(`http://127.0.0.1:${sink.port}/internal`, 302)
		});
		try {
			expect(await surfaceAccessible(surface.port!)).toBe(true);
			expect(sinkHits).toBe(0);
		} finally {
			await surface.stop(true);
			await sink.stop(true);
		}
	});
});

describe('relaunching a dead surface', () => {
	const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };
	const realFetch = globalThis.fetch;
	let row: InstanceRow | undefined;
	let release: (() => void) | undefined;

	afterEach(() => {
		release?.();
		release = undefined;
		if (row) {
			stopHealthMonitor(row.id);
			stopLogCapture(row.id);
			deleteInstanceRow(row.id);
			row = undefined;
		}
		globalThis.fetch = realFetch;
		g.__codebayDocker = undefined;
	});

	let containerId: string;
	const gatedId = `health-gated-${crypto.randomUUID()}`;

	interface FakeState {
		startedAt: string;
		gate?: Promise<void>;
		/** Fails the next inspect the way a daemon hiccup (HTTP 500) does. */
		inspectBlip?: boolean;
		/** How the relaunch exec behaves: runs, fails before running, or never finishes. */
		exec?: 'ok' | 'fail' | 'wedge';
	}

	/**
	 * `startedAt` is read on every inspect, so a test can restart the container between ticks. Every
	 * other id reads as stopped, so rows left in the shared DB, earlier tests' included, never get a monitor.
	 */
	function fakeContainer(state: FakeState) {
		containerId = `health-relaunch-${crypto.randomUUID()}`;
		const scripts: string[] = [];
		const container = {
			inspect: async () => {
				if (state.inspectBlip) {
					state.inspectBlip = false;
					throw Object.assign(new Error('server error'), { statusCode: 500 });
				}
				return { State: { Running: true, StartedAt: state.startedAt } };
			},
			exec: async (cfg: { Cmd: string[] }) => {
				scripts.push(cfg.Cmd[2] ?? '');
				// Only the relaunch misbehaves; the injection checks share the exec seam.
				const relaunch = (cfg.Cmd[2] ?? '').includes('code-server --bind-addr');
				if (relaunch && state.exec === 'fail') throw new Error('exec create failed');
				const stream = new PassThrough();
				if (relaunch && state.exec === 'wedge') release = () => stream.end();
				else stream.end();
				return {
					start: async () => stream,
					modem: { demuxStream: (s: PassThrough) => s.resume() },
					inspect: async () => ({ ExitCode: 0 })
				};
			}
		};
		const stopped = { inspect: async () => ({ State: { Running: false } }) };
		const gated = {
			inspect: async () => {
				await state.gate;
				return { State: { Running: false } };
			}
		};
		g.__codebayDocker = Promise.resolve({
			getContainer: (id: string) =>
				id === containerId ? container : id === gatedId ? gated : stopped
		});
		return () => scripts.filter((s) => s.includes('code-server --bind-addr')).length;
	}

	function instanceRow(overrides: Partial<InstanceRow> = {}): InstanceRow {
		return {
			id: `health-relaunch-${crypto.randomUUID()}`,
			name: 'health-relaunch',
			source_path: '/src',
			workspace_path: '/ws',
			// Never dialled (fetch is stubbed), and outside the 8001–8999 range Codebay allocates from.
			host_port: 1,
			container_id: containerId,
			remote_workspace_folder: '/workspace',
			status: 'running',
			error: null,
			created_at: Date.now(),
			bridge_token: 'tok',
			remote_user: 'node',
			image_source: 'local',
			avatar: null,
			mode: 'ide',
			terminal_split: 0,
			config_migrated: 1,
			...overrides
		};
	}

	function stubSurface(up: boolean): void {
		globalThis.fetch = (async () => {
			if (!up) throw new Error('ECONNREFUSED');
			return new Response('ok');
		}) as unknown as typeof fetch;
	}

	/** One probe, plus whatever relaunch it set off. */
	async function step(id: string): Promise<void> {
		await probeNow(id);
		await relaunchesSettled();
	}

	async function monitor(surfaceUp: boolean): Promise<InstanceRow> {
		stubSurface(surfaceUp);
		const r = (row = instanceRow());
		insertInstance(r);
		syncHealthMonitors([r]);
		await step(r.id);
		return r;
	}

	test('relaunches once per container start, including a restart no tick saw', async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z' };
		const relaunches = fakeContainer(state);
		const r = await monitor(false);
		expect(relaunches()).toBe(1);

		// Still down a probe later, but this start already had its try.
		await step(r.id);
		expect(relaunches()).toBe(1);

		// A `docker restart` between two ticks: the container never looked stopped, only newer.
		state.startedAt = '2026-01-01T00:05:00Z';
		await step(r.id);
		expect(relaunches()).toBe(2);
	});

	test('leaves a surface that answers alone, even if a later probe in that start fails', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		const r = await monitor(true);
		stubSurface(false);
		await step(r.id);
		expect(relaunches()).toBe(0);
	});

	// A relaunch clears the folderOpen marker, so a monitor that an inspect blip stopped and the next
	// reconcile restarted must not take the same start for a new one.
	test('a monitor replaced within a start does not relaunch again', async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z' };
		const relaunches = fakeContainer(state);
		const r = await monitor(false);
		expect(relaunches()).toBe(1);

		state.inspectBlip = true;
		await step(r.id);
		expect(currentHealthSnapshots().some((s) => s.id === r.id)).toBe(false);

		syncHealthMonitors([r]);
		await step(r.id);
		expect(relaunches()).toBe(1);
	});

	test('retries a relaunch that never ran, up to three times per start', async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z', exec: 'fail' };
		const relaunches = fakeContainer(state);
		const r = await monitor(false);
		await step(r.id);
		await step(r.id);
		expect(relaunches()).toBe(3);
		await step(r.id);
		expect(relaunches()).toBe(3);

		// A new start gets fresh tries.
		state.exec = 'ok';
		state.startedAt = '2026-01-01T00:05:00Z';
		await step(r.id);
		expect(relaunches()).toBe(4);
	});

	test('a relaunch exec that never returns does not stall the probes', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z', exec: 'wedge' });
		stubSurface(false);
		const r = (row = instanceRow());
		insertInstance(r);
		syncHealthMonitors([r]);
		await probeNow(r.id);
		while (relaunches() === 0) await Bun.sleep(1);
		const before = currentHealthSnapshots().find((s) => s.id === r.id)!.health.checkedAt;

		await Bun.sleep(2);
		await probeNow(r.id);
		const after = currentHealthSnapshots().find((s) => s.id === r.id)!.health.checkedAt;
		expect(after).toBeGreaterThan(before);
		// Still in flight, so no second launcher is stacked beside it.
		expect(relaunches()).toBe(1);
	});

	// A rebuild marks the row `creating` before it removes the old container, which the inspect may see.
	test("a reconcile doesn't write over a status that changed during its inspect", async () => {
		let open!: () => void;
		fakeContainer({
			startedAt: '2026-01-01T00:00:00Z',
			gate: new Promise<void>((resolve) => (open = resolve))
		});
		const gatedRow = instanceRow({
			id: `health-gated-${crypto.randomUUID()}`,
			container_id: gatedId
		});
		insertInstance(gatedRow);
		try {
			const stale = listInstances();
			updateInstance(gatedRow.id, { status: 'creating' });
			open();
			await stale;
			expect(getInstance(gatedRow.id)?.status).toBe('creating');
		} finally {
			deleteInstanceRow(gatedRow.id);
		}
	});

	test('a reconcile that read the rows before an instance turned running keeps its monitor', async () => {
		let open!: () => void;
		const state: FakeState = {
			startedAt: '2026-01-01T00:00:00Z',
			gate: new Promise<void>((resolve) => (open = resolve))
		};
		fakeContainer(state);
		// Parks the reconcile on its inspect, after it has read the rows.
		const gatedRow = instanceRow({
			id: `health-gated-${crypto.randomUUID()}`,
			container_id: gatedId
		});
		insertInstance(gatedRow);
		try {
			const stale = listInstances();
			const r = await monitor(false);

			open();
			await stale;
			expect(currentHealthSnapshots().some((s) => s.id === r.id)).toBe(true);
		} finally {
			deleteInstanceRow(gatedRow.id);
		}
	});
});
