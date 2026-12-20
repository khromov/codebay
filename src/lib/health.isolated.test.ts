import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import {
	deleteInstanceRow,
	getInstance,
	insertInstance,
	updateInstance,
	type InstanceRow
} from './db.server.ts';
import {
	CRASH_BACKOFF_MS,
	currentHealthSnapshots,
	gaveUp,
	newStartState,
	nextProbeDelay,
	probeNow,
	relaunchDecision,
	relaunchesSettled,
	relaunchForStart,
	stopHealthMonitor,
	surfaceAccessible,
	syncHealthMonitors
} from './health.server.ts';
import { listInstances } from './instances.server.ts';
import { CLEAR_STALE_RUN_MARKER } from './agent-runs.server.ts';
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

describe('relaunchDecision', () => {
	const S = 1000;

	/** A start whose surface has answered, as every crash begins. */
	function answered() {
		const start = newStartState('start-1');
		expect(relaunchDecision(start, true, 0)).toBeNull();
		return start;
	}

	test('relaunches a surface that never answered, up to three tries, never as a crash', () => {
		const start = newStartState('start-1');
		expect(relaunchDecision(start, false, 0)).toBe('boot');
		expect(relaunchDecision(start, false, 5 * S)).toBe('boot');
		expect(relaunchDecision(start, false, 10 * S)).toBe('boot');
		expect(relaunchDecision(start, false, 600 * S)).toBeNull();
	});

	test('a probe blip, or three failures inside 10 s, never relaunches', () => {
		const start = answered();
		expect(relaunchDecision(start, false, 5 * S)).toBeNull();
		expect(relaunchDecision(start, true, 10 * S)).toBeNull();
		// Three in a row, but only 2 s apart.
		expect(relaunchDecision(start, false, 11 * S)).toBeNull();
		expect(relaunchDecision(start, false, 12 * S)).toBeNull();
		expect(relaunchDecision(start, false, 13 * S)).toBeNull();
		// The same outage, once it has lasted 10 s.
		expect(relaunchDecision(start, false, 21 * S)).toBe('crash');
	});

	test('backs off 10 s, 30 s and 2 min, then gives up exactly once', () => {
		const start = answered();
		const crashes: number[] = [];
		let gaveUpAt: number | null = null;
		// A surface that never comes back, probed every 5 s for 10 minutes.
		for (let t = 5 * S; t <= 600 * S; t += 5 * S) {
			const d = relaunchDecision(start, false, t);
			if (d === 'crash') crashes.push(t / S);
			if (d === 'gave-up') {
				expect(gaveUpAt).toBeNull();
				gaveUpAt = t / S;
			}
		}
		// Each wait counts from the first failure after the previous relaunch, one probe later.
		expect(crashes).toEqual([15, 50, 175]);
		expect(gaveUpAt).toBe(190);
		expect(gaveUp(start)).toBe(true);
		expect(CRASH_BACKOFF_MS).toHaveLength(3);
	});

	test('a recovery keeps the backoff step, and ten minutes up resets it', () => {
		const start = answered();
		for (const t of [5, 10, 15]) relaunchDecision(start, false, t * S);
		expect(start.crashRelaunches).toBe(1);
		// Back up, then down again: the next relaunch waits 30 s, not 10 s.
		relaunchDecision(start, true, 20 * S);
		for (const t of [25, 30, 35, 40, 45]) expect(relaunchDecision(start, false, t * S)).toBeNull();
		expect(relaunchDecision(start, false, 55 * S)).toBe('crash');
		// Ten minutes of answering refills the budget.
		relaunchDecision(start, true, 60 * S);
		relaunchDecision(start, true, 660 * S);
		expect(start.crashRelaunches).toBe(0);
	});

	// Review: a single failed probe used to restart the uptime clock, so stray blips kept the budget spent.
	test('stray blips between crashes still let ten minutes of uptime refill the budget', () => {
		const start = answered();
		for (const t of [5, 10, 15]) relaunchDecision(start, false, t * S);
		expect(start.crashRelaunches).toBe(1);
		relaunchDecision(start, true, 20 * S);
		for (let t = 25; t <= 700; t += 5) relaunchDecision(start, t % 120 !== 0, t * S);
		expect(start.crashRelaunches).toBe(0);
	});

	// Review: a clock stepped back an hour mid-outage delayed the relaunch by that hour.
	test('a clock stepped backwards does not stretch the wait', () => {
		const start = answered();
		relaunchDecision(start, false, 3600 * S);
		relaunchDecision(start, false, 3605 * S);
		expect(relaunchDecision(start, false, 5 * S)).toBeNull();
		expect(relaunchDecision(start, false, 10 * S)).toBeNull();
		expect(relaunchDecision(start, false, 15 * S)).toBe('crash');
	});

	// Review: with 1 s probes the give-up came 3 s after the last relaunch, before a slow surface could bind.
	test('gives up only after the last relaunch has had 10 s, and announces it once per budget', () => {
		const start = answered();
		start.crashRelaunches = CRASH_BACKOFF_MS.length;
		for (let t = 1; t < 10; t++) expect(relaunchDecision(start, false, t * S)).toBeNull();
		expect(relaunchDecision(start, false, 11 * S)).toBe('gave-up');
		expect(gaveUp(start)).toBe(true);
		// Flapping after the cap: the notice follows the surface, the announcement doesn't repeat.
		relaunchDecision(start, true, 12 * S);
		expect(gaveUp(start)).toBe(false);
		for (let t = 13; t <= 60; t++) expect(relaunchDecision(start, false, t * S)).toBeNull();
		expect(gaveUp(start)).toBe(true);
	});

	test('nothing is decided, or counted, while a relaunch is in flight', () => {
		const start = answered();
		start.relaunching = new Promise(() => undefined);
		for (const t of [5, 10, 15, 20]) expect(relaunchDecision(start, false, t * S)).toBeNull();
		expect(start.failures).toBe(0);
	});
});

describe('relaunching a dead surface', () => {
	const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };
	const realFetch = globalThis.fetch;
	let row: InstanceRow | undefined;
	let release: (() => void) | undefined;

	afterEach(() => {
		setSystemTime();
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
	function fakeContainer(state: FakeState, scripts: string[] = []) {
		containerId = `health-relaunch-${crypto.randomUUID()}`;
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

	/** Steps the monitor once at wall-clock second `t`. */
	async function stepAt(id: string, t: number): Promise<void> {
		setSystemTime(new Date(Date.UTC(2026, 0, 1) + t * 1000));
		await step(id);
	}

	const snapshotOf = (id: string) => currentHealthSnapshots().find((s) => s.id === id)?.health;

	test('relaunches a surface that crashed within a start, once the outage outlasts a blip', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		await stepAt(r.id, 5);
		await stepAt(r.id, 10);
		expect(relaunches()).toBe(0);
		await stepAt(r.id, 15);
		expect(relaunches()).toBe(1);
	});

	test('a crash-looping surface backs off, stops after three, and health says so', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		const at: number[] = [];
		for (let t = 5; t <= 900; t += 5) {
			const before = relaunches();
			await stepAt(r.id, t);
			if (relaunches() > before) at.push(t);
		}
		expect(at).toEqual([15, 50, 175]);
		expect(snapshotOf(r.id)?.surfaceGaveUp).toBe(true);
		expect(snapshotOf(r.id)?.codeServerAccessible).toBe(false);
	});

	test('a new container start resets the backoff', async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z' };
		const relaunches = fakeContainer(state);
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		for (let t = 5; t <= 300; t += 5) await stepAt(r.id, t);
		expect(relaunches()).toBe(3);
		expect(snapshotOf(r.id)?.surfaceGaveUp).toBe(true);

		state.startedAt = '2026-01-01T00:05:00Z';
		await stepAt(r.id, 305);
		// A fresh start: its boot try, and no stale "gave up".
		expect(relaunches()).toBe(4);
		expect(snapshotOf(r.id)?.surfaceGaveUp).toBe(false);
		stubSurface(true);
		await stepAt(r.id, 310);
		stubSurface(false);
		for (const t of [315, 320, 325]) await stepAt(r.id, t);
		expect(relaunches()).toBe(5);
	});

	// The crash path reuses relaunchSurface, whose marker step checks for a live run first.
	test('a crash relaunch only clears the agent-run marker through the live-run check', async () => {
		const scripts: string[] = [];
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' }, scripts);
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		for (const t of [5, 10, 15]) await stepAt(r.id, t);
		expect(relaunches()).toBe(1);
		const launch = scripts.find((s) => s.includes('code-server --bind-addr'))!;
		expect(launch).toContain(CLEAR_STALE_RUN_MARKER);
		expect(launch).not.toMatch(/; rm -f "\$HOME\/\.codebay-agent-active"/);
	});

	test("startInstance's relaunch and the monitor's first look at that start launch once", async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z', exec: 'wedge' };
		const relaunches = fakeContainer(state);
		stubSurface(false);
		const r = (row = instanceRow());
		insertInstance(r);
		const starting = relaunchForStart(r);
		while (relaunches() === 0) await Bun.sleep(1);
		// The monitor probes while that launch is still in flight, then after it finished.
		syncHealthMonitors([r]);
		await probeNow(r.id);
		release!();
		await starting;
		await step(r.id);
		expect(relaunches()).toBe(1);
	});

	// Review: a surface that boot found already up, then lost before the monitor's first probe, was stranded.
	test('a surface found answering by the start relaunch is treated as crashed when it later dies', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		stubSurface(true);
		const r = (row = instanceRow());
		insertInstance(r);
		await relaunchForStart(r);
		stubSurface(false);
		syncHealthMonitors([r]);
		for (const t of [0, 5, 10]) await stepAt(r.id, t);
		expect(relaunches()).toBe(1);
	});

	// Review: a second start on a running sandbox decremented past zero and launched again.
	test('a second start relaunch for the same start is a no-op', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		stubSurface(false);
		const r = (row = instanceRow());
		insertInstance(r);
		await relaunchForStart(r);
		await relaunchForStart(r);
		expect(relaunches()).toBe(1);
	});

	// Review: a hung surface lost its folderOpen marker though its terminals were still alive.
	test("a crash relaunch leaves a hung surface's folderOpen marker alone", async () => {
		const scripts: string[] = [];
		fakeContainer({ startedAt: '2026-01-01T00:00:00Z' }, scripts);
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		for (const t of [5, 10, 15]) await stepAt(r.id, t);
		const launch = scripts.find((s) => s.includes('code-server --bind-addr'))!;
		const held = launch.indexOf('(exec 3<>/dev/tcp/127.0.0.1/8080) 2>/dev/null; then');
		expect(held).toBeGreaterThan(-1);
		expect(launch.indexOf('rm -f "$HOME/.codebay-terminal-launched"')).toBeGreaterThan(held);
	});

	test('probes while a crash relaunch is in flight never stack a second one', async () => {
		const state: FakeState = { startedAt: '2026-01-01T00:00:00Z' };
		const relaunches = fakeContainer(state);
		setSystemTime(new Date(Date.UTC(2026, 0, 1)));
		const r = await monitor(true);
		stubSurface(false);
		state.exec = 'wedge';
		for (let t = 5; t <= 400; t += 5) {
			setSystemTime(new Date(Date.UTC(2026, 0, 1) + t * 1000));
			await probeNow(r.id);
			if (t === 15) while (relaunches() === 0) await Bun.sleep(1);
		}
		expect(relaunches()).toBe(1);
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
