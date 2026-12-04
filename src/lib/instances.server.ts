import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
	claudeMirrorDir,
	CODE_SERVER_PORT,
	DATA_DIR,
	DEFAULT_COPY_IGNORE,
	DEFAULT_IMAGE,
	INSTANCES_DIR,
	parseCopyIgnore,
	TTYD_PORT
} from './config.server.ts';
import {
	allForwards,
	allInstances,
	closeDb,
	deleteForward,
	deleteForwards,
	deleteInstanceRow,
	getInstance,
	getOption,
	getRun,
	setOption,
	openRunFor,
	openRuns,
	insertForward,
	insertInstance,
	listForwards,
	recordFolder,
	updateInstance,
	usedPorts,
	type InstanceMode,
	type InstanceRow,
	type InstanceStatus
} from './db.server.ts';
import {
	builtImages,
	dockerAvailable,
	hostPortsInUse,
	isRunning,
	removeContainer,
	removeContainerOnly,
	removeImages,
	removeOrphanedImages,
	startContainer,
	stopContainer
} from './docker.server.ts';
import {
	AGENT_RUN_MARKER,
	copyWorkspace,
	devcontainerCliAvailable,
	devcontainerUp,
	INJECTIONS_DONE_FILE,
	launchCommandFor,
	readDeclaredContainerPorts,
	restoreCanonicalConfig,
	TERMINAL_LAUNCHED_MARKER,
	writeOverrideConfig
} from './devcontainer.server.ts';
import { writeContainerFile } from './container-files.server.ts';
import { execInContainer, type ExecTarget } from './exec.server.ts';
import { clearAttention, getAttention } from './bridge.server.ts';
import {
	instanceOriginMode,
	listenForInstance,
	stopListeningForInstance
} from './instance-origin.server.ts';
import { resolveInjectionStages } from './injections.server.ts';
import { cloneRepo, readGitBranch } from './git.server.ts';
import { isRepoUrl, parseRepoUrl } from './repo-url.ts';
import { getClaudePermissionMode } from '../container-injections/claude-permission-mode.ts';
import {
	customEnvVarsConfig,
	customEnvVarValues
} from '../container-injections/custom-env-vars.ts';
import {
	currentHealthSnapshots,
	stopHealthMonitor,
	surfaceAccessible,
	syncHealthMonitors
} from './health.server.ts';
import { runCapturePass, stopLogCapture, syncLogCapture } from './log-capture.server.ts';
import { currentRunSummaries, runSummary, setRunChangeHook, stopRun } from './agent-runs.server.ts';
import { isHostPortBindable, pickBindablePortAvoiding } from './ports.server.ts';
import { pickAvatar, pickUniqueAvatar } from '../avatars/pick.server.ts';
import { uploadEnabled } from './uploads.server.ts';
import type { ServerWebSocket } from 'bun';
import {
	isInstanceFilter,
	normalizeMode,
	type AgentRunSummary,
	type Instance,
	type InstanceFilter,
	type InstanceHealth,
	type Theme
} from '../types.ts';

/** The sprite a row shows: its persisted choice, or the id hash for rows created before avatars were stored. */
const effectiveAvatarName = (row: InstanceRow): string => row.avatar ?? pickAvatar(row.id).name;

/**
 * `bridge_token` authenticates the no-Basic-Auth `/api/bridge/` endpoint and `surface_secret` the
 * published editor port, so neither may reach the browser — every row handed to a route goes through here. Also resolves the avatar name so the
 * client renders by name (`findAvatar`) and never needs a hash function of its own.
 */
export function sanitizeInstance(
	row: InstanceRow
): Omit<InstanceRow, 'bridge_token' | 'surface_secret'> {
	const { bridge_token: _token, surface_secret: _secret, ...rest } = row;
	return { ...rest, avatar: effectiveAvatarName(row) };
}

interface LiveState {
	logs: string[];
	subscribers: Set<(chunk: string) => void>;
}

const globalForReg = globalThis as unknown as { __codebayRegistry?: Map<string, LiveState> };
const registry: Map<string, LiveState> = (globalForReg.__codebayRegistry ??= new Map());

/**
 * The ids `provision()` is currently building. A `creating` row is only left alone while its boot
 * is actually in flight — otherwise a server restart mid-boot would strand it there forever, since
 * reconcile skips `creating` and `rebuildInstance` refuses to touch it.
 */
const globalForBoots = globalThis as unknown as { __codebayProvisioning?: Set<string> };
const inFlight: Set<string> = (globalForBoots.__codebayProvisioning ??= new Set());

/**
 * Whether reconcile may re-derive a row's status from Docker. A live boot owns its own row until it
 * opens the instance itself; an orphaned `creating` row (the manager restarted mid-boot) must not
 * be left there, since nothing else would ever move it and Rebuild refuses to touch a booting row.
 */
export function reconcilesFromDocker(
	row: Pick<InstanceRow, 'id' | 'status'>,
	building: ReadonlySet<string>
): boolean {
	if (row.status === 'error') return false;
	return row.status !== 'creating' || !building.has(row.id);
}

function live(id: string): LiveState {
	let state = registry.get(id);
	if (!state) {
		state = { logs: [], subscribers: new Set() };
		registry.set(id, state);
	}
	return state;
}

/**
 * Cached so the redaction on every log chunk doesn't re-read the DB. Rebuilt lazily after the
 * settings action invalidates it; values shorter than 4 chars are skipped so a trivially short
 * secret can't blank out unrelated log text, and longest-first avoids a short value masking a
 * substring of a longer one.
 */
let secretValuesCache: string[] | null = null;

function getSecretValues(): string[] {
	if (secretValuesCache === null) {
		// The surface secrets ride `docker run -e` too, which the devcontainer CLI echoes into the log.
		const surfaceSecrets = allInstances().flatMap((r) =>
			r.surface_secret ? [r.surface_secret] : []
		);
		secretValuesCache = [...customEnvVarValues(), ...surfaceSecrets]
			.filter((v) => v.length >= 4)
			.sort((a, b) => b.length - a.length);
	}
	return secretValuesCache;
}

/** Call after the custom-env-vars setting changes so newly-added values redact from the next boot. */
export function invalidateSecretValues(): void {
	secretValuesCache = null;
}

/** Exported for tests; the boot flow reaches it only through `appendLog`. */
export function redactSecrets(text: string): string {
	for (const value of getSecretValues()) text = text.split(value).join('••••');
	return text;
}

function appendLog(id: string, chunk: string): void {
	chunk = redactSecrets(chunk);
	const state = live(id);
	state.logs.push(chunk);
	if (state.logs.length > 2000) state.logs.splice(0, state.logs.length - 2000);
	// Guard each send: a client that disconnected leaves a closed stream that throws.
	for (const sub of [...state.subscribers]) {
		try {
			sub(chunk);
		} catch {
			state.subscribers.delete(sub);
		}
	}
}

/** Replay buffered logs and stream future ones; returns an unsubscribe fn. */
export function subscribeLogs(id: string, onChunk: (chunk: string) => void): () => void {
	// Materializing an entry for an unknown id would let callers grow the registry unbounded.
	if (!registry.has(id) && !getInstance(id)) return () => {};
	const state = live(id);
	for (const line of state.logs) onChunk(line);
	state.subscribers.add(onChunk);
	return () => state.subscribers.delete(onChunk);
}

export type StreamEvent =
	| { type: 'instances'; data: Instance[] }
	| { type: 'health'; data: { id: string; health: InstanceHealth } }
	// Its own frame rather than a list reconcile: run progress ticks every few seconds, and
	// `reconcileInstances` runs a `docker inspect` per instance.
	| { type: 'run'; data: AgentRunSummary }
	| { type: 'preflight'; data: { docker: boolean; cli: boolean } }
	// `name` is the chosen sprite, or null for the default box logo. Lets the header swap live.
	| { type: 'pet'; data: { name: string | null } }
	// The dashboard run-state filter, so a change in one tab propagates to every open client.
	| { type: 'filter'; data: { value: InstanceFilter } }
	// The global default editor surface, so the picker's toggle follows a settings change.
	| { type: 'default-mode'; data: { mode: InstanceMode } }
	// The colour scheme, so a change in the settings popup repaints the window behind it.
	| { type: 'theme'; data: { value: Theme } }
	// Arms/disarms the drop zones on every open page when the setting flips.
	| { type: 'upload-enabled'; data: { enabled: boolean } };

interface StreamHub {
	sockets: Set<ServerWebSocket<unknown>>;
	timer: ReturnType<typeof setInterval> | null;
	lastListJson: string;
	lastPreflightJson: string;
}

const globalForHub = globalThis as unknown as { __codebayHub?: StreamHub };
const hub: StreamHub = (globalForHub.__codebayHub ??= {
	sockets: new Set(),
	timer: null,
	lastListJson: '',
	lastPreflightJson: ''
});

/** Docker + CLI only; auth stays SSR-only. */
async function backgroundPreflight(): Promise<{ docker: boolean; cli: boolean }> {
	const [docker, cli] = await Promise.all([dockerAvailable(), devcontainerCliAvailable()]);
	return { docker, cli };
}

function broadcast(event: StreamEvent): void {
	const frame = JSON.stringify(event);
	for (const ws of [...hub.sockets]) {
		try {
			ws.send(frame);
		} catch {
			hub.sockets.delete(ws);
		}
	}
}

function sendTo(ws: ServerWebSocket<unknown>, event: StreamEvent): void {
	try {
		ws.send(JSON.stringify(event));
	} catch {
		hub.sockets.delete(ws);
	}
}

export function broadcastHealth(id: string, health: InstanceHealth): void {
	broadcast({ type: 'health', data: { id, health } });
}

setRunChangeHook((runId) => {
	const row = getRun(runId);
	if (row) broadcast({ type: 'run', data: runSummary(row) });
});

/** Called from the settings action so every open dashboard swaps its header logo without a reload. */
export function broadcastPet(name: string | null): void {
	broadcast({ type: 'pet', data: { name } });
}

/** Called when the filter changes so every open dashboard reflects it without a reload. */
export function broadcastFilter(value: InstanceFilter): void {
	broadcast({ type: 'filter', data: { value } });
}

/** Settings opens in its own popup, so the dashboard behind it needs the new default pushed. */
export function broadcastDefaultMode(mode: InstanceMode): void {
	broadcast({ type: 'default-mode', data: { mode } });
}

/**
 * Same popup problem for the theme — but it lives in a cookie, not `options`, so there's
 * nothing to seed a reconnecting client with: its own cookie already drives the SSR paint.
 */
export function broadcastTheme(value: Theme): void {
	broadcast({ type: 'theme', data: { value } });
}

/** Settings opens in its own popup, so every open dashboard/IDE tab needs the new toggle pushed. */
export function broadcastUploadEnabled(enabled: boolean): void {
	broadcast({ type: 'upload-enabled', data: { enabled } });
}

async function reconcileInstances(force = false): Promise<void> {
	const list = await listInstances();
	const listJson = JSON.stringify(list);
	if (force || listJson !== hub.lastListJson) {
		hub.lastListJson = listJson;
		broadcast({ type: 'instances', data: list });
	}
}

/** Spawns a process, so only the periodic tick calls this — never `triggerReconcile`. */
async function reconcilePreflight(): Promise<void> {
	const pf = await backgroundPreflight();
	const pfJson = JSON.stringify(pf);
	if (pfJson !== hub.lastPreflightJson) {
		hub.lastPreflightJson = pfJson;
		broadcast({ type: 'preflight', data: pf });
	}
}

async function reconcileAndBroadcast(): Promise<void> {
	await reconcileInstances();
	await reconcilePreflight();
}

// A container holds its bridge token, so a hook in a loop must not stack one reconcile per request.
const RECONCILE_GAP_MS = 250;
// The Docker client has no timeout, so one wedged `inspect` must not hold every later push hostage.
const RECONCILE_DEADLINE_MS = 10_000;
let reconcileLoop: Promise<void> | null = null;
let reconcileQueued = false;

/**
 * Deliberately skips preflight: this fires on every attention-bridge ping, so
 * re-probing the CLI here would spawn a process per Claude tool-call boundary.
 */
export function triggerReconcile(): void {
	reconcileQueued = true;
	reconcileLoop ??= (async () => {
		try {
			while (reconcileQueued) {
				reconcileQueued = false;
				let deadline: ReturnType<typeof setTimeout> | undefined;
				try {
					await Promise.race([
						reconcileInstances(true),
						new Promise((resolve) => (deadline = setTimeout(resolve, RECONCILE_DEADLINE_MS)))
					]);
				} catch (err) {
					console.error('[reconcile] failed:', err);
				} finally {
					clearTimeout(deadline);
				}
				if (reconcileQueued) await Bun.sleep(RECONCILE_GAP_MS);
			}
		} finally {
			reconcileLoop = null;
		}
	})();
}

/** Resolves once every queued reconcile has broadcast, so tests can wait without sleeping. */
export function reconcileSettled(): Promise<void> {
	return reconcileLoop ?? Promise.resolve();
}

export function streamOpen(ws: ServerWebSocket<unknown>): void {
	hub.sockets.add(ws);
	if (!hub.timer) hub.timer = setInterval(() => void reconcileAndBroadcast(), 5000);
	// Seed everything up front so a fresh or reconnected client is correct without waiting a tick.
	void listInstances().then((list) => sendTo(ws, { type: 'instances', data: list }));
	for (const snap of currentHealthSnapshots()) sendTo(ws, { type: 'health', data: snap });
	for (const run of currentRunSummaries()) sendTo(ws, { type: 'run', data: run });
	void backgroundPreflight().then((pf) => sendTo(ws, { type: 'preflight', data: pf }));
	// Keeps a reconnecting client correct even if the pet changed while it was away.
	sendTo(ws, { type: 'pet', data: { name: getOption('pet') || null } });
	// Same, for the filter, so a client that reconnects picks up a change made while it was away.
	const savedFilter = getOption('instance_filter');
	sendTo(ws, {
		type: 'filter',
		data: { value: isInstanceFilter(savedFilter) ? savedFilter : 'all' }
	});
	// Same, for the default mode the picker's toggle seeds from.
	sendTo(ws, { type: 'default-mode', data: { mode: getDefaultMode() } });
	// Same, for the upload toggle, so a reconnecting client's drop zones match the current setting.
	sendTo(ws, { type: 'upload-enabled', data: { enabled: uploadEnabled() } });
}

export function streamClose(ws: ServerWebSocket<unknown>): void {
	hub.sockets.delete(ws);
	if (hub.sockets.size === 0 && hub.timer) {
		clearInterval(hub.timer);
		hub.timer = null;
	}
}

// Bridges the gap between allocating a port and persisting it, so two concurrent
// allocations can't pick the same DB-free port; the TTL stops a failed insert from
// leaking that port out of the range forever.
const RESERVATION_TTL_MS = 60_000;
const globalForPorts = globalThis as unknown as { __codebayReservedPorts?: Map<number, number> };
const reservedPorts: Map<number, number> = (globalForPorts.__codebayReservedPorts ??= new Map());

/**
 * A browser keeps an origin's service workers, storage and permissions after its instance is gone,
 * so a port that once served an editor isn't handed to another browser-facing use while any other is free.
 */
const RETIRED_ORIGIN_PORTS_KEY = 'retired_origin_ports';

function retiredOriginPorts(): Set<number> {
	try {
		const ports = JSON.parse(getOption(RETIRED_ORIGIN_PORTS_KEY) ?? '[]') as unknown[];
		return new Set(ports.filter((p): p is number => Number.isInteger(p)));
	} catch {
		return new Set();
	}
}

function retireOriginPort(port: number | null): void {
	if (!port) return;
	const ports = retiredOriginPorts();
	ports.add(port);
	setOption(RETIRED_ORIGIN_PORTS_KEY, JSON.stringify([...ports]));
}

/** `browserFacing`: an instance origin or a forward, i.e. a port the user's browser will load. */
async function allocatePort(opts: { browserFacing?: boolean } = {}): Promise<number> {
	const dbPorts = new Set(usedPorts());
	// A container can outlive its DB row, so ask Docker what's actually published too.
	const dockerPorts = new Set(await hostPortsInUse());
	const now = Date.now();
	for (const [port, reservedAt] of reservedPorts) {
		if (dbPorts.has(port) || now - reservedAt > RESERVATION_TTL_MS) reservedPorts.delete(port);
	}
	const { port, reused } = await pickBindablePortAvoiding(
		[dbPorts, dockerPorts, new Set(reservedPorts.keys())],
		opts.browserFacing ? retiredOriginPorts() : new Set(),
		isHostPortBindable
	);
	if (reused) {
		console.warn(
			`⚠ Reusing port ${port}, which once served a deleted instance's editor: every other port is taken, so the browser data that instance left on it carries over`
		);
	}
	reservedPorts.set(port, now);
	return port;
}

/**
 * Port mode only: each instance's editor is served by its own manager listener, so its origin is
 * distinct from the manager's and every sibling's. A port something else has since taken moves.
 */
async function ensureInstanceOrigin(row: InstanceRow): Promise<void> {
	if (instanceOriginMode() !== 'port') return;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (row.origin_port && listenForInstance(row.id, row.origin_port)) return;
		const stale = row.origin_port;
		retireOriginPort(stale);
		row.origin_port = await allocatePort({ browserFacing: true });
		updateInstance(row.id, { origin_port: row.origin_port });
		if (stale)
			console.warn(
				`⚠ Instance ${row.id}: origin port ${stale} is taken, moving to ${row.origin_port}`
			);
	}
	console.warn(`⚠ Instance ${row.id}: could not bind an origin port; its editor is unreachable`);
}

/** Boot-time: rows that predate per-instance origins get a port here, the rest get their listener back. */
export async function ensureInstanceOrigins(): Promise<number[]> {
	const ports: number[] = [];
	for (const row of allInstances()) {
		await ensureInstanceOrigin(row);
		if (row.origin_port) ports.push(row.origin_port);
	}
	return ports;
}

async function assertDir(path: string): Promise<void> {
	let info;
	try {
		info = await stat(path);
	} catch {
		throw new Error(`Folder does not exist: ${path}`);
	}
	if (!info.isDirectory()) throw new Error(`Not a folder: ${path}`);
}

function elapsed(startMs: number): string {
	return `${((Date.now() - startMs) / 1000).toFixed(1)}s`;
}

function failInstance(id: string, err: unknown): void {
	const message = (err as Error).message;
	updateInstance(id, { status: 'error', error: message });
	appendLog(id, `\n✗ Error: ${message}\n`);
	triggerReconcile();
}

async function boot(row: InstanceRow, opts: { branch?: string } = {}): Promise<void> {
	// Claims the row for the copy/clone phase, which runs ahead of the build; provision() re-claims
	// it and owns the release from there.
	inFlight.add(row.id);
	try {
		const sourceStart = Date.now();
		if (isRepoUrl(row.source_path)) {
			appendLog(row.id, `Cloning ${row.source_path} → ${row.workspace_path}\n`);
			await cloneRepo(row.source_path, row.workspace_path, (chunk) => appendLog(row.id, chunk), {
				branch: opts.branch
			});
			appendLog(row.id, `⏱ clone: ${elapsed(sourceStart)}\n`);
		} else {
			appendLog(row.id, `Copying ${row.source_path} → ${row.workspace_path}\n`);
			const ignore = parseCopyIgnore(getOption('copy_ignore_patterns') ?? DEFAULT_COPY_IGNORE);
			const { dereferencedSymlinks } = await copyWorkspace(
				row.source_path,
				row.workspace_path,
				ignore
			);
			if (dereferencedSymlinks > 0) {
				appendLog(
					row.id,
					`⚠ ${dereferencedSymlinks} symlink(s) copied as regular files — Windows needs Developer Mode (or admin rights) to recreate symlinks, so edits to them no longer write through to their targets
`
				);
			}
			appendLog(row.id, `⏱ copy: ${elapsed(sourceStart)}\n`);
		}
		await seedDeclaredPorts(row);
	} catch (err) {
		inFlight.delete(row.id);
		failInstance(row.id, err);
		return;
	}
	await provision(row);
}

/** Reads the project's own `devcontainer.json`, which the config injection never touches. */
async function seedDeclaredPorts(row: InstanceRow): Promise<void> {
	const existing = new Set(listForwards(row.id).map((f) => f.container_port));
	for (const containerPort of await readDeclaredContainerPorts(row.workspace_path)) {
		if (existing.has(containerPort)) continue;
		const hostPort = await allocatePort({ browserFacing: true });
		insertForward({
			instance_id: row.id,
			container_port: containerPort,
			host_port: hostPort,
			created_at: Date.now()
		});
		existing.add(containerPort);
		appendLog(row.id, `Forwarding declared port ${containerPort} → localhost:${hostPort}\n`);
	}
}

const surfaceLabel = (mode: InstanceMode) =>
	mode === 'terminal' ? 'ttyd terminal' : 'code-server';

/**
 * Moves an instance off a host port that something outside Docker has taken over, which otherwise
 * strands it forever — the container publishes fine but nothing reaches it from the host. Requires
 * the port to be *both* unbindable and dead, because a rebuild doesn't stop the old container
 * first: a healthy instance's port is always unbindable here, and its surface still answers.
 */
async function rescueHijackedPort(row: InstanceRow): Promise<void> {
	if (await isHostPortBindable(row.host_port)) return;
	if (await surfaceAccessible(row.host_port)) return;
	const stale = row.host_port;
	const port = await allocatePort();
	updateInstance(row.id, { host_port: port });
	row.host_port = port;
	appendLog(
		row.id,
		`⚠ Host port ${stale} is held by another process and isn't reachable — moving to ${port}\n`
	);
}

/** Never re-copies the workspace, so in-container edits survive a rebuild. */
async function provision(row: InstanceRow, opts: { noCache?: boolean } = {}): Promise<void> {
	// Held so the `catch` can release the container-side launcher's wait on a boot that dies.
	let containerId: string | null = null;
	inFlight.add(row.id);
	try {
		// Migrates instances created before the merged config moved to its own file — one-shot per
		// instance, so a later rebuild can never claw back a config the user has since edited.
		if (!row.config_migrated) {
			const migrated = await restoreCanonicalConfig(row.workspace_path);
			if (migrated === 'restored' || migrated === 'deleted') {
				appendLog(
					row.id,
					'Restored the project devcontainer config (Codebay now keeps its merged config in a separate file)\n'
				);
			}
			// 'unknown' means git itself failed to answer; leave the flag unset so the next rebuild retries.
			if (migrated !== 'unknown') {
				updateInstance(row.id, { config_migrated: 1 });
				row.config_migrated = 1;
			}
		}
		// On a rebuild `devcontainer up --remove-existing-container` discards the old container's
		// ~/.claude, so drain it first; a first boot has no container_id and skips straight past.
		if (row.container_id) {
			stopLogCapture(row.id);
			await runCapturePass(row).catch(() => undefined);
		}
		await rescueHijackedPort(row);
		const forwards = listForwards(row.id).map((f) => ({
			container_port: f.container_port,
			host_port: f.host_port
		}));
		appendLog(row.id, `Injecting ${surfaceLabel(row.mode)} (host port ${row.host_port})\n`);
		const defaultImage = getOption('default_image') ?? DEFAULT_IMAGE;
		// Mounted read-only for claude-history to restore from, so it has to exist before the boot —
		// and it has to be mounted *after* the drain above, or a rebuild would restore a stale mirror.
		const mirrorDir = claudeMirrorDir(row.id);
		mkdirSync(mirrorDir, { recursive: true });
		if (!row.surface_secret) {
			// Minted here rather than at creation so a row that predates it gets one on its next rebuild.
			row.surface_secret = randomBytes(32).toString('hex');
			updateInstance(row.id, { surface_secret: row.surface_secret });
			invalidateSecretValues();
		}
		const { imageSource, configPath, overrideConfigPath } = await writeOverrideConfig(
			row.workspace_path,
			row.host_port,
			forwards,
			defaultImage,
			row.mode,
			getClaudePermissionMode(),
			customEnvVarsConfig()?.vars ?? [],
			mirrorDir,
			row.surface_secret
		);
		updateInstance(row.id, { image_source: imageSource });

		const noCache = opts.noCache || getOption('disable_build_cache') === '1';
		if (noCache) appendLog(row.id, `Building without cache (--build-no-cache)\n`);

		// Listed before the build re-tags these names, which leaves the old IDs unreachable by name.
		const staleImages = await builtImages(row.workspace_path);
		// The CLI's --remove-existing-container matches by the devcontainer.config_file label, and
		// deliberately ignores a workspace match whose label differs — so a container left by a build
		// that labelled itself differently would survive and keep the host port. Drop it ourselves.
		if (row.container_id && !(await removeContainerOnly(row.container_id))) {
			appendLog(
				row.id,
				`⚠ Could not remove the previous container (${row.container_id.slice(0, 12)}) — if the boot fails on a busy port, remove it manually\n`
			);
		}

		appendLog(row.id, `Starting devcontainer…\n`);
		const upStart = Date.now();
		const result = await devcontainerUp(row.workspace_path, (chunk) => appendLog(row.id, chunk), {
			noCache,
			configPath: configPath ?? undefined,
			overrideConfigPath
		});
		appendLog(row.id, `⏱ devcontainer up: ${elapsed(upStart)}\n`);
		// Ahead of the outcome check (a failed build may still have re-tagged a layer) and not awaited,
		// since dropping gigabytes of old layers mustn't hold up the boot.
		void removeOrphanedImages(staleImages).then((kept) => {
			for (const why of kept) appendLog(row.id, `⚠ Could not remove the previous image ${why}\n`);
		});

		if (result.outcome !== 'success' || !result.containerId) {
			throw new Error(
				result.message || result.description || `devcontainer up failed (${result.outcome})`
			);
		}

		containerId = result.containerId;
		// The row deliberately stays `creating` until the injections below finish: `running` is what
		// opens the IDE/terminal to the user, and a container whose setup is still landing isn't ready.
		updateInstance(row.id, {
			container_id: result.containerId,
			remote_workspace_folder: result.remoteWorkspaceFolder ?? null,
			remote_user: result.remoteUser ?? null,
			error: null
		});

		// updateInstance writes the DB, not `row`; mirror the fields so `target.instance`
		// (e.g. remote_workspace_folder, which claude-trust keys on) isn't the stale pre-boot row.
		row.container_id = result.containerId;
		row.remote_workspace_folder = result.remoteWorkspaceFolder ?? null;
		row.remote_user = result.remoteUser ?? null;

		const target = {
			containerId: result.containerId,
			remoteUser: result.remoteUser,
			instance: row
		};
		// Stages parallelize independent injections; per-injection failures are still swallowed
		// so one bad injection can't abort the rest of provisioning.
		const injectionsStart = Date.now();
		for (const stage of resolveInjectionStages(row.mode)) {
			await Promise.all(
				stage.map(async (injection) => {
					try {
						await injection.apply(target, (msg) => appendLog(row.id, msg));
					} catch (err) {
						appendLog(row.id, `⚠ ${injection.label} injection failed: ${(err as Error).message}\n`);
					}
				})
			);
		}
		appendLog(row.id, `⏱ injections: ${elapsed(injectionsStart)}\n`);

		// Unblocks the terminal launcher's wait; written even after ⚠s — its timeout is the fallback.
		await writeInjectionsDone(row.id, target);

		// postStartCommand ran before the injections above, and its launcher bails when the binary
		// is missing — so a container whose build-time ttyd install failed got it too late to be
		// started. No-ops (one accessibility probe) whenever postStart already brought the port up.
		await relaunchSurface(row);

		// Everything the instance needs is in place, so open it to the user: this is what lights up
		// Open IDE/terminal, the proxy, and the health and log-capture monitors.
		updateInstance(row.id, { status: 'running' });
		row.status = 'running';

		appendLog(row.id, `\n✓ Instance running — open it from the Codebay dashboard\n`);
		triggerReconcile();
	} catch (err) {
		// The launcher waits minutes for the sentinel, so a boot that will never write it must say so.
		if (containerId)
			await writeInjectionsDone(row.id, { containerId, remoteUser: row.remote_user });
		failInstance(row.id, err);
	} finally {
		inFlight.delete(row.id);
	}
}

/**
 * `writeContainerFile` reports failure by return value rather than throwing, and a sentinel that
 * never lands leaves the launcher waiting out its whole bound — so surface it in the boot log.
 */
async function writeInjectionsDone(id: string, target: ExecTarget): Promise<void> {
	const res = await writeContainerFile(
		target,
		{ dir: '$HOME', name: INJECTIONS_DONE_FILE },
		'done\n'
	).catch((err: Error) => ({ ok: false, error: err.message }));
	if (!res.ok) appendLog(id, `⚠ Could not mark setup complete in the container: ${res.error}\n`);
}

/** The first instance keeps the bare name; later collisions get a `#2`, `#3`, … suffix. */
function uniqueName(desired: string, excludeId?: string): string {
	const taken = new Set(
		allInstances()
			.filter((row) => row.id !== excludeId)
			.map((row) => row.name)
	);
	if (!taken.has(desired)) return desired;
	for (let n = 2; ; n++) {
		const candidate = `${desired} #${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/** The global fallback the picker's mode toggle starts on; a per-instance choice overrides it. */
export function getDefaultMode(): InstanceMode {
	return normalizeMode(getOption('default_mode'));
}

/** `source` is either a local folder (copied) or a Git URL (cloned); boot runs in the background. */
export async function createInstance(
	source: string,
	name?: string,
	opts: { branch?: string; mode?: InstanceMode } = {}
): Promise<InstanceRow> {
	const parsedRepo = parseRepoUrl(source);
	if (parsedRepo) {
		// Normalize to the clean https clone URL so re-picks from history dedupe.
		source = parsedRepo.cloneUrl;
	} else {
		await assertDir(source);
	}
	const id = crypto.randomUUID();
	// Resolved first, since `basename('/a/..')` is `..`, which `join` collapses onto the instances root.
	const base = parsedRepo?.repo || basename(resolve(source)) || 'workspace';
	// A sibling of the history mirror, so a `claude` folder (any case, for macOS) would *be* the mirror.
	const folderName =
		base.toLowerCase() === basename(claudeMirrorDir(id)) ? `${base}-workspace` : base;
	const hostPort = await allocatePort();
	const originPort =
		instanceOriginMode() === 'port' ? await allocatePort({ browserFacing: true }) : null;
	const row: InstanceRow = {
		id,
		name: uniqueName(name?.trim() || base),
		source_path: source,
		workspace_path: join(INSTANCES_DIR, id, folderName),
		host_port: hostPort,
		container_id: null,
		remote_workspace_folder: null,
		status: 'creating',
		error: null,
		created_at: Date.now(),
		bridge_token: crypto.randomUUID().replace(/-/g, ''),
		remote_user: null,
		image_source: null,
		// Kept synchronous through insertInstance so two concurrent creations can't claim the same free sprite.
		avatar: pickUniqueAvatar(id, allInstances().map(effectiveAvatarName)).name,
		mode: opts.mode ?? getDefaultMode(),
		terminal_split: 0,
		// Born under the separate-config scheme, so there is never a legacy injection to undo.
		config_migrated: 1,
		origin_port: originPort,
		surface_secret: null
	};
	insertInstance(row);
	await ensureInstanceOrigin(row);
	// Strip the de-dup `#2` suffix so the recent-folders list keeps the base name.
	recordFolder(source, row.name.replace(/ #\d+$/, ''));
	triggerReconcile();
	void boot(row, { branch: opts.branch });
	return row;
}

/** List instances, reconciling persisted status against the live Docker state. */
export async function listInstances(): Promise<Instance[]> {
	const rows = allInstances();
	// Polled rather than persisted, because the branch changes inside the container.
	const branches = new Map<string, string | null>();
	await Promise.all(
		rows.map(async (row) => {
			if (!row.container_id || !reconcilesFromDocker(row, inFlight)) return;
			const running = await isRunning(row.container_id);
			const next: InstanceStatus = running ? 'running' : 'stopped';
			if (next !== row.status) {
				// Only reachable for a `creating` row whose boot died with the manager, and its
				// injections will never finish — so stop the container-side launcher waiting on them.
				if (row.status === 'creating') {
					appendLog(row.id, `\n⚠ Setup was interrupted — Rebuild to run it again\n`);
					void writeInjectionsDone(row.id, {
						containerId: row.container_id,
						remoteUser: row.remote_user
					});
				}
				updateInstance(row.id, { status: next });
				row.status = next;
			}
			// The workspace is bind-mounted, so the host copy's .git/HEAD tracks the container.
			branches.set(row.id, await readGitBranch(row.workspace_path));
		})
	);
	// Reconcile is the only place that knows the current running set.
	syncHealthMonitors(rows);
	syncLogCapture(rows);
	// Distinguishes a forward that's live from one still pending a rebuild.
	const openPorts = new Map<string, Set<number>>();
	for (const { id, health } of currentHealthSnapshots()) {
		openPorts.set(id, new Set(health.openPorts));
	}
	// One query for every sandbox rather than one per row, since this runs on every reconcile tick.
	const runs = new Map(openRuns().map((run) => [run.instance_id, runSummary(run)]));
	const forwards = new Map<
		string,
		{ container_port: number; host_port: number; open: boolean }[]
	>();
	for (const f of allForwards()) {
		const list = forwards.get(f.instance_id) ?? [];
		list.push({
			container_port: f.container_port,
			host_port: f.host_port,
			open: openPorts.get(f.instance_id)?.has(f.container_port) ?? false
		});
		forwards.set(f.instance_id, list);
	}
	return rows.map((row) => ({
		...sanitizeInstance(row),
		// Resolve legacy null rows to their hashed sprite here so the client only sees an
		// unresolvable name when a persisted sprite was actually removed from the catalog.
		avatar: effectiveAvatarName(row),
		git_branch: branches.get(row.id) ?? null,
		attention: getAttention(row.id),
		forwarded_ports: forwards.get(row.id) ?? [],
		active_run: runs.get(row.id) ?? null
	}));
}

/**
 * Remembers whether the terminal's scratch-shell pane was left open. Deliberately skips
 * `triggerReconcile()` — it's a per-instance UI preference read once at page load, so pushing the
 * whole instance list to every socket on each toggle would be pure noise.
 */
export function setTerminalSplit(id: string, open: boolean): InstanceRow {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	updateInstance(id, { terminal_split: open ? 1 : 0 });
	return getInstance(id)!;
}

export function renameInstance(id: string, name: string): InstanceRow {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	const trimmed = name.trim();
	if (!trimmed) throw new Error('Name cannot be empty');
	const unique = trimmed === row.name ? trimmed : uniqueName(trimmed, id);
	updateInstance(id, { name: unique });
	triggerReconcile();
	return getInstance(id)!;
}

/** Only persists the mapping — `rebuildInstance` is what actually publishes it. */
export async function addForwardedPort(id: string, containerPort: number): Promise<InstanceRow> {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
		throw new Error('Port must be an integer between 1 and 65535');
	}
	// Forwards publish on PUBLISH_HOST (0.0.0.0 under HOST=0.0.0.0), so forwarding the port the
	// instance is actually served on would republish code-server/ttyd — neither of which has auth
	// of its own — outside the Basic-Auth-gated proxy. Scoped to the live surface on purpose: in
	// terminal mode nothing listens on 8080, and it's far too common an app port to reserve.
	const reserved = row.mode === 'terminal' ? TTYD_PORT : CODE_SERVER_PORT;
	if (containerPort === reserved) {
		throw new Error(
			`Port ${reserved} is reserved for ${row.mode === 'terminal' ? 'the terminal' : 'code-server'}`
		);
	}
	if (listForwards(id).some((f) => f.container_port === containerPort)) {
		throw new Error(`Port ${containerPort} is already forwarded`);
	}
	insertForward({
		instance_id: id,
		container_port: containerPort,
		host_port: await allocatePort({ browserFacing: true }),
		created_at: Date.now()
	});
	triggerReconcile();
	return getInstance(id)!;
}

/** Only persists the removal — `rebuildInstance` is what actually unpublishes it. */
export function removeForwardedPort(id: string, containerPort: number): InstanceRow {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	deleteForward(id, containerPort);
	triggerReconcile();
	return getInstance(id)!;
}

/** Recreates the container, but not the workspace copy, so in-container edits survive. */
export function rebuildInstance(id: string, opts: { noCache?: boolean } = {}): InstanceRow {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	if (inFlight.has(id)) return row; // a build is already in flight
	// The rebuild replaces the container the run's detached process lives in, so it can never
	// report back — fail it now rather than leaving the poller to time it out.
	void cancelActiveRun(id, 'the sandbox was rebuilt');
	// Claimed before the broadcast below, which can reconcile synchronously: an unclaimed `creating`
	// row reads as orphaned, and reconcile would flip it straight back off `creating`.
	inFlight.add(id);
	updateInstance(id, { status: 'creating', error: null });
	triggerReconcile();
	const fresh = getInstance(id)!;
	appendLog(
		id,
		opts.noCache ? `\n— Rebuilding without cache —\n` : `\n— Rebuilding to apply port changes —\n`
	);
	void provision(fresh, opts);
	return fresh;
}

/** Returns how many rebuilds were kicked off; each runs in the background. */
export function rebuildRunningInstancesNoCache(): number {
	const running = allInstances().filter((r) => r.status === 'running' && r.container_id);
	for (const row of running) rebuildInstance(row.id, { noCache: true });
	return running.length;
}

/** Single-quote a path for the shell, so a workspace folder with spaces survives the `cd`. */
function quote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `postStartCommand` is a devcontainer-CLI lifecycle hook, not a container entrypoint, so a plain
 * `docker start` never re-runs it and the ttyd daemon it backgrounded is gone. IDE mode only
 * survives because the code-server feature ships an entrypoint of its own; ttyd has no equivalent.
 * Both launchers are guarded by a probe of their own port, so re-running one against a healthy
 * container is a no-op.
 */
export async function relaunchSurface(row: InstanceRow): Promise<void> {
	if (!row.container_id) return;

	// No run survives a container restart, but its marker does when the container was stopped out
	// from under it — left in place, every launcher would keep opening a plain shell instead of Claude.
	const steps: string[] = [`rm -f "$HOME/${AGENT_RUN_MARKER}"`];
	// The folderOpen task's run-once gate is meant to span one container run, but the marker file
	// outlives it — left in place, a restarted IDE container never reopens the Claude terminal.
	if (row.mode !== 'terminal') steps.push(`rm -f "$HOME/${TERMINAL_LAUNCHED_MARKER}"`);
	// code-server comes back on its own (its feature ships a container entrypoint), so only launch
	// a surface that is actually down rather than racing the entrypoint for the port.
	if (!(await surfaceAccessible(row.host_port))) steps.push(launchCommandFor(row.mode));
	if (!steps.length) return;

	// Both launchers resolve paths off `$PWD`, which under postStartCommand is the workspace
	// folder; an exec only inherits the image's WorkingDir, so re-establish it explicitly.
	const cd = row.remote_workspace_folder
		? `cd ${quote(row.remote_workspace_folder)} || exit 1; `
		: '';
	const res = await execInContainer(
		{ containerId: row.container_id, remoteUser: row.remote_user },
		{ script: cd + steps.join('; ') }
	);
	if (!res.ok) {
		appendLog(row.id, `⚠ Could not relaunch ${surfaceLabel(row.mode)}: ${res.error}\n`);
	}
}

export async function startInstance(id: string): Promise<InstanceRow> {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	if (!row.container_id) throw new Error('Instance has no container yet');
	const ok = await startContainer(row.container_id);
	// Awaited so the first health tick after the reconcile below already sees a listening port.
	if (ok) await relaunchSurface(row);
	updateInstance(id, {
		status: ok ? 'running' : 'error',
		error: ok ? null : 'Failed to start container'
	});
	triggerReconcile();
	return getInstance(id)!;
}

/** Runs are per-container, so any transition that replaces or stops one has to settle them first. */
async function cancelActiveRun(id: string, reason: string): Promise<void> {
	const open = openRunFor(id);
	if (open) await stopRun(open.id, reason).catch(() => undefined);
}

export async function stopInstance(id: string): Promise<InstanceRow> {
	const row = getInstance(id);
	if (!row) throw new Error('Instance not found');
	await cancelActiveRun(id, 'the sandbox was stopped');
	// A later delete can't exec into a stopped container, so this is the last chance to mirror.
	stopLogCapture(id);
	if (row.container_id) await runCapturePass(row).catch(() => undefined);
	const ok = row.container_id ? await stopContainer(row.container_id) : true;
	updateInstance(id, {
		status: ok ? 'stopped' : 'error',
		error: ok ? null : 'Failed to stop container'
	});
	clearAttention(id);
	triggerReconcile();
	return getInstance(id)!;
}

export async function deleteInstance(id: string): Promise<void> {
	const row = getInstance(id);
	if (!row) return;
	await cancelActiveRun(id, 'the sandbox was deleted');
	stopHealthMonitor(id);
	// Mirror the tail of the session before the transcripts die with the container; the periodic
	// chain is stopped first so it can't race this last pass. The flat <LOGS_DIR>/*-<id>.jsonl
	// archive is deliberately left on disk; the per-instance mirror goes with the instance below.
	stopLogCapture(id);
	if (row.container_id) {
		await runCapturePass(row).catch(() => undefined);
		await removeContainer(row.container_id);
	}
	// By workspace path rather than off the container, so a boot that failed before recording one is covered.
	const images = await builtImages(row.workspace_path);
	for (const why of await removeImages(images.map((i) => i.tag))) {
		console.warn(`⚠ Kept image ${why}`);
	}
	await rm(join(INSTANCES_DIR, id), { recursive: true, force: true });
	deleteForwards(id);
	deleteInstanceRow(id);
	stopListeningForInstance(id);
	retireOriginPort(row.origin_port);
	registry.delete(id);
	clearAttention(id);
	triggerReconcile();
}

export async function deleteAllInstances(ids?: string[]): Promise<void> {
	const only = ids && new Set(ids);
	for (const row of allInstances()) {
		if (only && !only.has(row.id)) continue;
		await deleteInstance(row.id);
	}
}

/** The exit is deferred so the HTTP response can flush before the server dies. */
export async function deleteDatabaseAndShutdown(): Promise<void> {
	await deleteAllInstances();
	closeDb();
	await rm(DATA_DIR, { recursive: true, force: true });
	setTimeout(() => process.exit(0), 150);
}
