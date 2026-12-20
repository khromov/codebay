import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { insertInstance, type InstanceRow } from './db.server.ts';
import {
	nextProbeDelay,
	relaunchDue,
	stopHealthMonitor,
	surfaceAccessible,
	syncHealthMonitors
} from './health.server.ts';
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

describe('relaunchDue', () => {
	test('relaunches a dead surface on the first start a monitor sees', () => {
		expect(relaunchDue(null, 'start-1', false)).toBe(true);
	});

	test('relaunches after a restart, even one no tick saw the container stopped for', () => {
		expect(relaunchDue('start-1', 'start-2', false)).toBe(true);
	});

	// relaunchSurface also clears the agent-run marker, which must survive a probe that merely
	// times out while a run keeps the surface busy.
	test('never relaunches within a start it has already seen', () => {
		expect(relaunchDue('start-1', 'start-1', false)).toBe(false);
	});

	test('never relaunches a surface that answers', () => {
		expect(relaunchDue(null, 'start-1', true)).toBe(false);
		expect(relaunchDue('start-1', 'start-2', true)).toBe(false);
	});
});

describe('relaunching a dead surface', () => {
	const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };
	const realFetch = globalThis.fetch;
	let row: InstanceRow;

	afterEach(() => {
		stopHealthMonitor(row.id);
		globalThis.fetch = realFetch;
		g.__codebayDocker = undefined;
	});

	const containerId = `health-relaunch-${crypto.randomUUID()}`;

	/**
	 * `startedAt` is read on every inspect, so a test can restart the container between ticks. Every
	 * other id reads as stopped, so rows other test files left in the shared DB never get a monitor.
	 */
	function fakeContainer(state: { startedAt: string }) {
		const scripts: string[] = [];
		const container = {
			inspect: async () => ({ State: { Running: true, StartedAt: state.startedAt } }),
			exec: async (cfg: { Cmd: string[] }) => {
				scripts.push(cfg.Cmd[2] ?? '');
				return {
					start: async () => new PassThrough().end(),
					modem: { demuxStream: (s: PassThrough) => s.resume() },
					inspect: async () => ({ ExitCode: 0 })
				};
			}
		};
		const stopped = { inspect: async () => ({ State: { Running: false } }) };
		g.__codebayDocker = Promise.resolve({
			getContainer: (id: string) => (id === containerId ? container : stopped)
		});
		return () => scripts.filter((s) => s.includes('code-server --bind-addr')).length;
	}

	function monitor(surfaceUp: boolean): void {
		globalThis.fetch = (async () => {
			if (!surfaceUp) throw new Error('ECONNREFUSED');
			return new Response('ok');
		}) as unknown as typeof fetch;
		row = {
			id: `health-relaunch-${crypto.randomUUID()}`,
			name: 'health-relaunch',
			source_path: '/src',
			workspace_path: '/ws',
			host_port: 8001,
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
			config_migrated: 1
		};
		insertInstance(row);
		syncHealthMonitors([row]);
	}

	async function eventually(done: () => boolean, ms = 3000): Promise<void> {
		const deadline = Date.now() + ms;
		while (!done() && Date.now() < deadline) await Bun.sleep(10);
		expect(done()).toBe(true);
	}

	test('relaunches once per container start, including a restart no tick saw', async () => {
		const state = { startedAt: '2026-01-01T00:00:00Z' };
		const relaunches = fakeContainer(state);
		monitor(false);
		await eventually(() => relaunches() === 1);
		// The re-probe right after the relaunch still finds it down, but this start already had its try.
		await Bun.sleep(200);
		expect(relaunches()).toBe(1);

		// A `docker restart` between two ticks: the container never looked stopped, only newer.
		state.startedAt = '2026-01-01T00:05:00Z';
		await eventually(() => relaunches() === 2);
	});

	test('leaves a surface that answers alone', async () => {
		const relaunches = fakeContainer({ startedAt: '2026-01-01T00:00:00Z' });
		monitor(true);
		await Bun.sleep(200);
		expect(relaunches()).toBe(0);
	});
});
