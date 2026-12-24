import { type InstanceRow } from './db.server.ts';
import { publishedContainerPorts, runningSince } from './docker.server.ts';
import { appendLog, broadcastHealth, relaunchSurface, surfaceLabel } from './instances.server.ts';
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
	/** The start this monitor last probed, so it earns the fast cadence again whoever created that start's state. */
	since: string | null;
	row: InstanceRow;
	/** The probe in flight, so `probeNow` never runs a second one beside it. */
	pending: Promise<void>;
}

// Pin to globalThis so dev-mode hot reload doesn't orphan the interval timers.
const globalForHealth = globalThis as unknown as { __codebayHealth?: Map<string, Monitor> };
const monitors: Map<string, Monitor> = (globalForHealth.__codebayHealth ??= new Map());

/** Tries per container start, so a transient exec failure doesn't leave the surface down until the next one. */
const BOOT_TRIES = 3;

/** Failed probes in a row before a surface that has answered counts as crashed, so one blip never relaunches. */
const CRASH_FAILURES = 3;

/** How long a crashed surface must stay down before each relaunch in one start; its length is the cap. */
export const CRASH_BACKOFF_MS = [10_000, 30_000, 120_000];

/** Up this long and the backoff starts over, so a crash a week apart isn't held against the next one. */
const CRASH_STABLE_MS = 10 * 60_000;

export interface StartState {
	/** `State.StartedAt`, which changes on every start — including a `docker restart` no tick saw. */
	since: string;
	/** Launcher tries before the surface first answers; one that ran spends the rest. */
	bootTriesLeft: number;
	/** Once the surface has answered, an outage is a crash rather than a slow boot. */
	answered: boolean;
	/** Failed probes in a row since the surface last answered or was last relaunched for a crash. */
	failures: number;
	/** When that run of failures began. */
	downSince: number;
	/** When the surface last started answering, or null while it is down. */
	upSince: number | null;
	crashRelaunches: number;
	/** The budget is spent and the give-up was announced; cleared only when the budget refills. */
	exhausted: boolean;
	relaunching: Promise<void> | null;
}

export function newStartState(since: string): StartState {
	return {
		since,
		bootTriesLeft: BOOT_TRIES,
		answered: false,
		failures: 0,
		downSince: 0,
		upSince: null,
		crashRelaunches: 0,
		exhausted: false,
		relaunching: null
	};
}

/**
 * Folds one probe into a start's state and says what to do about it; kept free of I/O so the
 * thresholds can be tested on their own. `gave-up` is returned once, when the last relaunch fails too.
 */
export function relaunchDecision(
	start: StartState,
	accessible: boolean,
	now: number
): 'boot' | 'crash' | 'gave-up' | null {
	// A clock stepped backwards would otherwise stretch the next wait by the size of the step.
	start.downSince = Math.min(start.downSince, now);
	if (start.upSince !== null) start.upSince = Math.min(start.upSince, now);
	if (accessible) {
		start.answered = true;
		start.bootTriesLeft = 0;
		start.failures = 0;
		start.upSince ??= now;
		if (now - start.upSince >= CRASH_STABLE_MS) {
			start.crashRelaunches = 0;
			start.exhausted = false;
		}
		return null;
	}
	// The surface a relaunch in flight is starting can't be judged yet.
	if (start.relaunching) return null;
	if (!start.answered) {
		if (start.bootTriesLeft <= 0) return null;
		start.bootTriesLeft--;
		return 'boot';
	}
	if (start.failures++ === 0) start.downSince = now;
	if (start.failures < CRASH_FAILURES) return null;
	// Only a real outage restarts the uptime that refills the budget, so stray blips can't hold it off.
	start.upSince = null;
	// Giving up waits out the first backoff too, so a slow last relaunch isn't declared dead early.
	const wait = CRASH_BACKOFF_MS[start.crashRelaunches] ?? CRASH_BACKOFF_MS[0]!;
	if (now - start.downSince < wait) return null;
	if (start.crashRelaunches >= CRASH_BACKOFF_MS.length) {
		if (start.exhausted) return null;
		start.exhausted = true;
		return 'gave-up';
	}
	start.crashRelaunches++;
	start.failures = 0;
	return 'crash';
}

/** True once a start's crash relaunches are spent and the last one didn't bring the surface back. */
export function gaveUp(start: StartState): boolean {
	return start.exhausted && start.failures >= CRASH_FAILURES;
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

function startFor(containerId: string, since: string): StartState {
	let start = starts.get(containerId);
	if (start?.since !== since) {
		start = newStartState(since);
		starts.set(containerId, start);
	}
	return start;
}

/**
 * Runs beside the probe chain rather than inside it, so a wedged exec can't stall the monitor. A boot
 * relaunch that never ran keeps the start's remaining tries; a crash relaunch only acts on a surface
 * that is still down, so one that recovered on its own keeps its markers.
 */
function relaunch(row: InstanceRow, start: StartState, kind: 'boot' | 'crash'): Promise<void> {
	if (kind === 'crash') {
		appendLog(
			row.id,
			`⚠ ${surfaceLabel(row.mode)} stopped answering; relaunching it (${start.crashRelaunches}/${CRASH_BACKOFF_MS.length})\n`
		);
	}
	start.relaunching = relaunchSurface(row, { onlyIfDown: kind === 'crash' })
		.then(
			(result) => {
				// Found answering (postStart got there first), so a later outage is a crash, not a slow boot.
				if (result === 'up') start.answered = true;
				if (kind === 'boot' && result !== 'failed') start.bootTriesLeft = 0;
			},
			() => undefined
		)
		.finally(() => (start.relaunching = null));
	return start.relaunching;
}

/**
 * For boot and `startInstance`, which relaunch a fresh start themselves: going through the start's
 * state means the monitor's first look at that start doesn't launch a second copy beside theirs.
 */
export async function relaunchForStart(row: InstanceRow): Promise<void> {
	const since = row.container_id ? await runningSince(row.container_id) : null;
	if (since === null) return void (await relaunchSurface(row));
	const start = startFor(row.container_id!, since);
	if (start.relaunching) return start.relaunching;
	// Already relaunched for this start (a second start on a running sandbox), so the monitor owns it now.
	if (start.answered || start.bootTriesLeft < BOOT_TRIES) return;
	start.bootTriesLeft--;
	await relaunch(row, start, 'boot');
}

/** Resolves once every relaunch in flight has finished, so tests can count them without sleeping. */
export async function relaunchesSettled(): Promise<void> {
	await Promise.all([...starts.values()].map((s) => s.relaunching));
}

async function tick(row: InstanceRow, mon: Monitor): Promise<void> {
	const { health: snapshot, since } = await check(row);
	// Every broadcast carries the flag, or a stale tick's would clear the UI's crash-loop notice.
	const known = since === null ? undefined : starts.get(row.container_id!);
	if (known?.since === since) snapshot.surfaceGaveUp = gaveUp(known);
	// Replaced or stopped while the probe was in flight — rescheduling would leak a second chain.
	if (monitors.get(row.id) !== mon) return void broadcastHealth(row.id, snapshot);
	if (!snapshot.containerRunning || since === null) {
		broadcastHealth(row.id, snapshot);
		stopHealthMonitor(row.id);
		return;
	}
	if (mon.since !== since) {
		mon.since = since;
		// A restarted surface is as slow to come up as a fresh one, so it earns the fast cadence again.
		mon.startedAt = Date.now();
		mon.everAccessible = false;
	}
	const start = startFor(row.container_id!, since);
	const decision = relaunchDecision(start, snapshot.codeServerAccessible, Date.now());
	if (decision === 'boot' || decision === 'crash') void relaunch(row, start, decision);
	if (decision === 'gave-up') {
		appendLog(
			row.id,
			`⚠ ${surfaceLabel(row.mode)} keeps stopping, so Codebay stopped relaunching it. Restart the sandbox to try again.\n`
		);
	}
	snapshot.surfaceGaveUp = gaveUp(start);
	broadcastHealth(row.id, snapshot);
	mon.snapshot = snapshot;
	mon.everAccessible ||= snapshot.codeServerAccessible;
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
		since: null,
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
