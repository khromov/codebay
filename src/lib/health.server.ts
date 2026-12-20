import { type InstanceRow } from './db.server.ts';
import { publishedContainerPorts, runningSince } from './docker.server.ts';
import { broadcastHealth, relaunchSurface } from './instances.server.ts';
import { resolveInjections } from './injections.server.ts';
import type { InstanceHealth } from '../types.ts';

const REFRESH_MS = 5000;
const FAST_REFRESH_MS = 1000;
const FAST_WINDOW_MS = 120_000;

interface Monitor {
	snapshot: InstanceHealth | null;
	timer: ReturnType<typeof setTimeout>;
	startedAt: number;
	everAccessible: boolean;
	row: InstanceRow;
	/** The probe in flight, so `probeNow` never runs a second one beside it. */
	pending: Promise<void>;
}

// Pin to globalThis so dev-mode hot reload doesn't orphan the interval timers.
const globalForHealth = globalThis as unknown as { __codebayHealth?: Map<string, Monitor> };
const monitors: Map<string, Monitor> = (globalForHealth.__codebayHealth ??= new Map());

/** Tries per container start, so a transient exec failure doesn't leave the surface down until the next one. */
const RELAUNCH_ATTEMPTS = 3;

interface StartState {
	/** `State.StartedAt`, which changes on every start — including a `docker restart` no tick saw. */
	since: string;
	/** Zeroed once the surface answers, so a probe that merely times out later in the start never relaunches. */
	attemptsLeft: number;
	relaunching: Promise<void> | null;
}

/**
 * Keyed by container rather than kept on a Monitor, so a monitor replaced mid-start (an inspect blip,
 * an overlapping reconcile) doesn't take a start it has already relaunched for as a new one.
 */
const globalForStarts = globalThis as unknown as { __codebayStarts?: Map<string, StartState> };
const starts: Map<string, StartState> = (globalForStarts.__codebayStarts ??= new Map());

/** Named for what it measures — the served surface is ttyd in terminal mode, code-server in IDE. */
export async function surfaceAccessible(port: number): Promise<boolean> {
	try {
		// Any HTTP response at all (200/302/401/…) means the server is listening; following a
		// redirect would let whatever answers on the container's port aim this host-side GET anywhere.
		await fetch(`http://127.0.0.1:${port}/`, {
			redirect: 'manual',
			signal: AbortSignal.timeout(2000)
		});
		return true;
	} catch {
		return false;
	}
}

async function check(row: InstanceRow): Promise<{ health: InstanceHealth; since: string | null }> {
	const down: InstanceHealth = {
		containerRunning: false,
		codeServerAccessible: false,
		injections: [],
		openPorts: [],
		checkedAt: Date.now()
	};
	const containerId = row.container_id;
	const since = containerId ? await runningSince(containerId) : null;
	if (!containerId || since === null) return { health: down, since: null };

	// Probes as the recorded remote user, so `$HOME` resolves to the one the injection wrote to.
	const target = { containerId, remoteUser: row.remote_user, instance: row };
	const [accessible, openPorts, injectionResults] = await Promise.all([
		surfaceAccessible(row.host_port),
		publishedContainerPorts(containerId),
		Promise.all(
			resolveInjections(row.mode)
				.filter((i) => i.check)
				.map(async (i) => ({
					id: i.id,
					label: i.label,
					ok: await i.check!(target).catch(() => false)
				}))
		)
	]);
	return {
		health: {
			containerRunning: true,
			codeServerAccessible: accessible,
			injections: injectionResults,
			openPorts,
			checkedAt: Date.now()
		},
		since
	};
}

/** Probes at 1s until code-server first answers, so the IDE iframe can mount without waiting out
 * the 5s cadence; the window cap keeps a permanently-dead code-server off the fast path. */
export function nextProbeDelay(
	health: InstanceHealth,
	everAccessible: boolean,
	elapsedMs: number
): number {
	const waitingForFirstResponse =
		health.containerRunning && !health.codeServerAccessible && !everAccessible;
	return waitingForFirstResponse && elapsedMs < FAST_WINDOW_MS ? FAST_REFRESH_MS : REFRESH_MS;
}

/**
 * Runs beside the probe chain rather than inside it, so a wedged exec can't stall the monitor; a
 * relaunch that ran spends the start's remaining tries, while one that never ran leaves them for later ticks.
 */
function maybeRelaunch(row: InstanceRow, start: StartState): void {
	if (start.relaunching || start.attemptsLeft <= 0) return;
	start.attemptsLeft--;
	start.relaunching = relaunchSurface(row)
		.then(
			(ran) => {
				if (ran) start.attemptsLeft = 0;
			},
			() => undefined
		)
		.finally(() => (start.relaunching = null));
}

/** Resolves once every relaunch in flight has finished, so tests can count them without sleeping. */
export async function relaunchesSettled(): Promise<void> {
	await Promise.all([...starts.values()].map((s) => s.relaunching));
}

async function tick(row: InstanceRow, mon: Monitor): Promise<void> {
	const { health: snapshot, since } = await check(row);
	broadcastHealth(row.id, snapshot);
	// Replaced or stopped while the probe was in flight — rescheduling would leak a second chain.
	if (monitors.get(row.id) !== mon) return;
	if (!snapshot.containerRunning || since === null) {
		stopHealthMonitor(row.id);
		return;
	}
	let start = starts.get(row.container_id!);
	if (start?.since !== since) {
		start = { since, attemptsLeft: RELAUNCH_ATTEMPTS, relaunching: null };
		starts.set(row.container_id!, start);
		// A restarted surface is as slow to come up as a fresh one, so it earns the fast cadence again.
		mon.startedAt = Date.now();
		mon.everAccessible = false;
	}
	mon.snapshot = snapshot;
	mon.everAccessible ||= snapshot.codeServerAccessible;
	// A relaunch resets the folderOpen marker, so one for a busy surface would reopen the Claude terminal.
	if (snapshot.codeServerAccessible) start.attemptsLeft = 0;
	else maybeRelaunch(row, start);
	const delay = nextProbeDelay(snapshot, mon.everAccessible, Date.now() - mon.startedAt);
	mon.timer = setTimeout(() => void (mon.pending = tick(row, mon)), delay);
}

function startHealthMonitor(row: InstanceRow): Monitor {
	const existing = monitors.get(row.id);
	if (existing) return existing;
	const mon: Monitor = {
		snapshot: null,
		// Placeholder until the seed tick completes; it self-reschedules from then on.
		timer: setTimeout(() => undefined, 0),
		startedAt: Date.now(),
		everAccessible: false,
		row,
		pending: Promise.resolve()
	};
	monitors.set(row.id, mon);
	// Seed a snapshot rather than making the UI wait a full interval; the tick self-reschedules.
	mon.pending = tick(row, mon);
	return mon;
}

/** Runs the next probe now instead of on its timer, so tests can step a monitor without sleeping. */
export async function probeNow(id: string): Promise<void> {
	const mon = monitors.get(id);
	if (!mon) return;
	// Re-checked after each wait, so two callers take turns instead of forking a second chain.
	for (let p = mon.pending; ; p = mon.pending) {
		await p;
		if (mon.pending === p) break;
	}
	if (monitors.get(id) !== mon) return;
	clearTimeout(mon.timer);
	await (mon.pending = tick(mon.row, mon));
}

export function stopHealthMonitor(id: string): void {
	const mon = monitors.get(id);
	if (!mon) return;
	clearTimeout(mon.timer);
	monitors.delete(id);
}

/** Driven from the reconcile loop, so monitors track the container lifecycle automatically. */
export function syncHealthMonitors(rows: InstanceRow[]): void {
	const running = new Set(
		rows.filter((r) => r.status === 'running' && r.container_id).map((r) => r.id)
	);
	for (const row of rows) {
		if (running.has(row.id) && !monitors.has(row.id)) startHealthMonitor(row);
	}
	for (const id of [...monitors.keys()]) {
		if (!running.has(id)) stopHealthMonitor(id);
	}
	// Kept across a stop, so a monitor restarted by a reconcile blip still knows the start; pruned only
	// once no row names the container (deleted, or replaced by a rebuild).
	const containers = new Set(rows.map((r) => r.container_id));
	for (const id of [...starts.keys()]) {
		if (!containers.has(id)) starts.delete(id);
	}
}

/** For the proxy: whether something is already watching this instance for a start to relaunch after. */
export function hasHealthMonitor(id: string): boolean {
	return monitors.has(id);
}

export function currentHealthSnapshots(): { id: string; health: InstanceHealth }[] {
	const out: { id: string; health: InstanceHealth }[] = [];
	for (const [id, mon] of monitors) {
		if (mon.snapshot) out.push({ id, health: mon.snapshot });
	}
	return out;
}
