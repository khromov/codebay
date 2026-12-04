import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeMirrorDir, LOGS_DIR } from './config.server.ts';
import { getInstance, type InstanceRow } from './db.server.ts';
import { isRunning } from './docker.server.ts';
import { execInContainer } from './exec.server.ts';

/** Delta pulls are cheap, so a lazier cadence than the 5s health probe is plenty. */
const CAPTURE_MS = 10_000;

/** Per-fetch byte budget, so a container-written giant file reaches the host in exec-sized pieces. */
export const FETCH_CHUNK_BYTES = 2 * 1024 * 1024;

/** Fetches per periodic pass, so a giant (or sparse) file drains over several ticks. */
export const PASS_MAX_FETCHES = 64;

/** A final drain is the last look at a container's history, so it runs past `PASS_MAX_FETCHES` until this. */
const DRAIN_MAX_MS = 60_000;

/** Only frees a pass a container has wedged; generous, since the manifest forks per file. */
const CAPTURE_EXEC_TIMEOUT_MS = 120_000;

const MANIFEST_MARKER = '__CODEBAY_MANIFEST__';
export const FETCH_MARKER = '__CODEBAY_FETCH__';
const FILE_MARKER = '__CODEBAY_FILE__';
const END_MARKER = '__CODEBAY_END__';

export interface ManifestEntry {
	path: string;
	/** Path relative to the container's Claude config dir, e.g. `projects/-workspaces-foo/x.jsonl`. */
	relPath: string;
	size: number;
}

interface FetchJob {
	path: string;
	relPath: string;
	hostFileName: string;
	/** 1-indexed byte to `tail -c +N` from; 1 re-pulls the whole file. */
	startByte: number;
	/** Bytes to pull from `startByte`, capped at the manifest size so a growing file can't stretch a fetch. */
	length: number;
}

/**
 * Lists the transcript + history files with their byte sizes, led by the config dir itself so the
 * parser can derive each file's layout-preserving relative path rather than guess at the encoding.
 * `find`/`wc -c` (not GNU `-printf`) so it works on busybox containers too; the marker line lets
 * the parser skip login-shell noise.
 */
export function manifestScript(): string {
	return (
		`h=$(eval echo ~$(id -un)); cfg="\${CLAUDE_CONFIG_DIR:-$h/.claude}"; ` +
		`printf '%s\\n' '${MANIFEST_MARKER}'; ` +
		`printf '%s\\n' "$cfg"; ` +
		`{ find "$cfg" -maxdepth 1 -type f -name 'history.jsonl' 2>/dev/null; ` +
		`find "$cfg/projects" -type f -name '*.jsonl' 2>/dev/null; } | ` +
		`while IFS= read -r f; do printf '%s\\t%s\\n' "$f" "$(wc -c < "$f" | tr -d ' ')"; done; true`
	);
}

/**
 * One framed base64 block of `pathExpr` from `offsetExpr` to EOF (or `maxBytes`) — the shape
 * `parseFetchBlocks` reads. The exprs are spliced into a shell script, so callers pass shell
 * exprs, not values.
 */
export function tailBlockScript(
	pathExpr: string,
	offsetExpr: string,
	maxBytes?: number | string
): string {
	const cap = maxBytes !== undefined ? ` | head -c "${maxBytes}"` : '';
	return (
		`printf '${FILE_MARKER}\\t%s\\n' "${pathExpr}"; ` +
		`tail -c "+${offsetExpr}" "${pathExpr}" 2>/dev/null${cap} | base64; ` +
		`printf '\\n${END_MARKER}\\n'`
	);
}

/** Emits, per requested file, a framed block of `length` base64'd bytes from `startByte`. */
function fetchScript(): string {
	return (
		`printf '%s\\n' '${FETCH_MARKER}'; ` +
		`while [ "$#" -ge 3 ]; do p="$1"; o="$2"; n="$3"; shift 3; ` +
		`${tailBlockScript('$p', '$o', '$n')}; done`
	);
}

export function parseManifest(stdout: string): ManifestEntry[] {
	const at = stdout.indexOf(MANIFEST_MARKER);
	if (at === -1) return [];
	const [, cfgLine, ...lines] = stdout.slice(at + MANIFEST_MARKER.length).split('\n');
	// Trailing slashes would leave the relative path leading with one, breaking the host join.
	const cfg = (cfgLine ?? '').trim().replace(/\/+$/, '');
	if (!cfg) return [];
	const out: ManifestEntry[] = [];
	for (const line of lines) {
		const tab = line.indexOf('\t');
		if (tab === -1) continue;
		const path = line.slice(0, tab);
		const size = Number(line.slice(tab + 1).trim());
		// The container's login profile can shadow `wc`, and `head -c -N` means "all but N bytes".
		if (!path || !Number.isSafeInteger(size) || size < 0 || !path.startsWith(`${cfg}/`)) continue;
		const relPath = path.slice(cfg.length + 1);
		// `find` can't emit `..` today, but this gets joined onto a host dir, so don't rely on that.
		if (relPath.split('/').includes('..')) continue;
		out.push({ path, relPath, size });
	}
	return out;
}

/** A `/projects/` path is a session transcript; the only other file we list is `history.jsonl`. */
export function hostFileNameFor(instanceId: string, containerPath: string): string {
	const base = containerPath.split('/').pop() ?? containerPath;
	if (containerPath.includes('/projects/')) {
		return `transcript-${instanceId}-${base.replace(/\.jsonl$/, '')}.jsonl`;
	}
	return `history-${instanceId}.jsonl`;
}

/**
 * Diffs container sizes against the host mirrors: append new bytes, or re-pull a file that shrank.
 * Sized against the layout-preserving mirror, not the flat archive, because that one tracks the
 * container 1:1 — it's what gets mounted back in, so it must stay a byte-exact copy.
 */
export function planFetch(
	instanceId: string,
	manifest: ManifestEntry[],
	hostSize: (relPath: string) => number,
	budget = FETCH_CHUNK_BYTES
): FetchJob[] {
	const jobs: FetchJob[] = [];
	for (const { path, relPath, size } of manifest) {
		if (budget <= 0) break;
		const hostFileName = hostFileNameFor(instanceId, path);
		const existing = hostSize(relPath);
		if (size === existing) continue;
		const startByte = size < existing ? 1 : existing + 1;
		const length = Math.min(size - startByte + 1, budget);
		budget -= length;
		jobs.push({ path, relPath, hostFileName, startByte, length });
	}
	return jobs;
}

export function parseFetchBlocks(stdout: string): { path: string; base64: string }[] {
	const at = stdout.indexOf(FETCH_MARKER);
	if (at === -1) return [];
	const blocks: { path: string; base64: string }[] = [];
	for (const part of stdout
		.slice(at + FETCH_MARKER.length)
		.split(FILE_MARKER)
		.slice(1)) {
		const end = part.indexOf(END_MARKER);
		const seg = end === -1 ? part : part.slice(0, end);
		const nl = seg.indexOf('\n');
		if (nl === -1) continue;
		const path = seg.slice(0, nl).replace(/^\t/, '');
		// base64 wrapping (GNU wraps at 76 cols) is stripped so multi-line blocks decode cleanly.
		blocks.push({ path, base64: seg.slice(nl + 1).replace(/\s+/g, '') });
	}
	return blocks;
}

export function sizeOnDisk(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/**
 * A rebuild recreates the container (`--remove-existing-container`), so its `~/.claude` starts empty
 * and the next manifest reports a file smaller than our mirror. Archiving the mirror aside — rather
 * than overwriting it with the new container's few hundred bytes — is what makes retention real.
 */
function rollOver(dest: string): void {
	if (!existsSync(dest)) return;
	const dot = dest.lastIndexOf('.');
	const stem = dot === -1 ? dest : dest.slice(0, dot);
	const ext = dot === -1 ? '' : dest.slice(dot);
	for (let n = 1; ; n++) {
		const archive = `${stem}.${n}${ext}`;
		if (existsSync(archive)) continue;
		renameSync(dest, archive);
		return;
	}
}

/** Keeps `index.json` mapping the opaque UUID filenames back to a human-readable instance. */
function updateIndex(logsDir: string, row: InstanceRow): void {
	const indexPath = join(logsDir, 'index.json');
	let index: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
		if (parsed && typeof parsed === 'object') index = parsed as Record<string, unknown>;
	} catch {
		// Absent or corrupt — start fresh rather than lose this pass.
	}
	index[row.id] = {
		name: row.name,
		source_path: row.source_path,
		created_at: row.created_at,
		last_captured: Date.now()
	};
	writeFileSync(indexPath, JSON.stringify(index, null, 2));
}

interface CaptureDeps {
	exec?: typeof execInContainer;
	logsDir?: string;
	mirrorDir?: string;
}

interface PassLimits {
	fetches: number;
	ms: number;
}

// Pinned to globalThis like the capture timers, so a hot reload can't start a pass beside one in flight.
const globalForPasses = globalThis as unknown as {
	__codebayCapturePasses?: Map<string, Promise<unknown>>;
	__codebayCaptureDrains?: Map<string, number>;
};
/** The pass each instance is running or queued behind: two at once would both append the same delta. */
const passes: Map<string, Promise<unknown>> = (globalForPasses.__codebayCapturePasses ??=
	new Map());
/** Drains queued per instance, which a running pass yields to at its next fetch. */
const drainsQueued: Map<string, number> = (globalForPasses.__codebayCaptureDrains ??= new Map());

function enqueue(id: string, run: () => Promise<boolean>): Promise<boolean> {
	const pass = (passes.get(id) ?? Promise.resolve()).then(run);
	const settled = pass.catch(() => undefined);
	passes.set(id, settled);
	void settled.then(() => {
		if (passes.get(id) === settled) passes.delete(id);
	});
	return pass;
}

/**
 * One extraction pass: manifest → plan deltas → fetch → append/roll over host mirrors → index,
 * queued behind any pass already in flight for the instance. Resolves false when the container
 * could not be read, which is how `tick` detects a dead chain.
 */
export function runCapturePass(
	row: InstanceRow,
	deps: CaptureDeps = {},
	limits: PassLimits = { fetches: PASS_MAX_FETCHES, ms: Infinity }
): Promise<boolean> {
	return enqueue(row.id, () => capturePass(row, deps, limits));
}

async function capturePass(
	row: InstanceRow,
	deps: CaptureDeps,
	limits: PassLimits
): Promise<boolean> {
	if (!row.container_id) return false;
	const exec = deps.exec ?? execInContainer;
	const logsDir = deps.logsDir ?? LOGS_DIR;
	const mirrorDir = deps.mirrorDir ?? claudeMirrorDir(row.id);
	const target = { containerId: row.container_id, remoteUser: row.remote_user };

	const manifestRes = await exec(target, {
		script: manifestScript(),
		capture: true,
		timeoutMs: CAPTURE_EXEC_TIMEOUT_MS
	});
	if (!manifestRes.ok) return false;
	const manifest = parseManifest(manifestRes.stdout);

	mkdirSync(logsDir, { recursive: true });
	const deadline = Date.now() + limits.ms;
	// Re-planned against the mirror after every fetch, so a backlog bigger than one budget drains in order.
	for (
		let fetches = 0;
		fetches < limits.fetches && Date.now() < deadline && !drainsQueued.has(row.id);
		fetches++
	) {
		const jobs = planFetch(row.id, manifest, (rel) => sizeOnDisk(join(mirrorDir, rel)));
		if (!jobs.length) break;
		const args = ['fetch'];
		for (const j of jobs) args.push(j.path, String(j.startByte), String(j.length));
		const fetchRes = await exec(target, {
			script: fetchScript(),
			args,
			capture: true,
			timeoutMs: CAPTURE_EXEC_TIMEOUT_MS
		});
		if (!fetchRes.ok) break;
		let pulled = 0;
		const byPath = new Map(jobs.map((j) => [j.path, j]));
		for (const block of parseFetchBlocks(fetchRes.stdout)) {
			const job = byPath.get(block.path);
			if (!job) continue;
			const bytes = Buffer.from(block.base64, 'base64');
			pulled += bytes.length;
			const archive = join(logsDir, job.hostFileName);
			const mirror = join(mirrorDir, job.relPath);
			mkdirSync(dirname(mirror), { recursive: true });
			// The archive keeps every generation; the mirror only ever holds what the container
			// holds, since it gets mounted back in and a stale byte would resurface as history.
			// Any whole-file pull rolls, since a pre-mirror instance's archive would otherwise double.
			if (job.startByte === 1) {
				rollOver(archive);
				writeFileSync(mirror, bytes);
			} else {
				appendFileSync(mirror, bytes);
			}
			appendFileSync(archive, bytes);
		}
		// A file that shrank since the manifest would otherwise be re-planned at the same offset every time.
		if (!pulled) break;
	}
	updateIndex(logsDir, row);
	return true;
}

/**
 * The pass a stop, delete or rebuild runs before the container (and its unmirrored history) goes;
 * the pass ahead of it stops at its next fetch, so a stop never waits out a whole backlog first.
 */
export function drainCapture(row: InstanceRow, deps: CaptureDeps = {}): Promise<boolean> {
	drainsQueued.set(row.id, (drainsQueued.get(row.id) ?? 0) + 1);
	return enqueue(row.id, () => {
		const left = drainsQueued.get(row.id)! - 1;
		if (left) drainsQueued.set(row.id, left);
		else drainsQueued.delete(row.id);
		return capturePass(row, deps, { fetches: Infinity, ms: DRAIN_MAX_MS });
	});
}

interface Capture {
	timer: ReturnType<typeof setTimeout>;
}

// Pinned to globalThis so dev-mode hot reload doesn't orphan the interval timers.
const globalForCapture = globalThis as unknown as { __codebayLogCapture?: Map<string, Capture> };
const captures: Map<string, Capture> = (globalForCapture.__codebayLogCapture ??= new Map());

async function tick(id: string, cap: Capture): Promise<void> {
	// Re-read every tick: a rename has to reach index.json, and a stale container_id would exec
	// against a container that no longer exists.
	const row = getInstance(id);
	// Best-effort: a failed pass (container just stopped, transient exec error) must not kill the loop.
	const ok = row ? await runCapturePass(row).catch(() => false) : false;
	// syncLogCapture would normally stop us, but it only runs from the reconcile loop, which is idle
	// whenever no client is connected — so a container that died on its own has to end the chain here.
	const alive =
		ok || (!!row?.container_id && (await isRunning(row.container_id).catch(() => false)));
	// Stopped or replaced while the pass was in flight — rescheduling would leak a second chain.
	if (captures.get(id) !== cap) return;
	if (!alive) {
		stopLogCapture(id);
		return;
	}
	cap.timer = setTimeout(() => void tick(id, cap), CAPTURE_MS);
}

function startLogCapture(id: string): void {
	if (captures.has(id)) return;
	const cap: Capture = { timer: setTimeout(() => undefined, 0) };
	captures.set(id, cap);
	// Seed a pass now so a short-lived session is captured without waiting a full interval.
	void tick(id, cap);
}

/** Stops the timer only — the mirrored logs are retained on disk past instance deletion. */
export function stopLogCapture(id: string): void {
	const cap = captures.get(id);
	if (!cap) return;
	clearTimeout(cap.timer);
	captures.delete(id);
}

/** Driven from the reconcile loop, so capture tracks the container lifecycle automatically. */
export function syncLogCapture(rows: InstanceRow[]): void {
	const running = new Set(
		rows.filter((r) => r.status === 'running' && r.container_id).map((r) => r.id)
	);
	for (const row of rows) {
		if (running.has(row.id) && !captures.has(row.id)) startLogCapture(row.id);
	}
	for (const id of [...captures.keys()]) {
		if (!running.has(id)) stopLogCapture(id);
	}
}
