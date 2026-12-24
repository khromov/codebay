import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
	deleteFolderHistory,
	deleteInstanceRow,
	getInstance,
	insertInstance,
	setOption,
	type InstanceRow
} from './db.server.ts';
import {
	createInstance,
	deleteInstance,
	invalidateSecretValues,
	listInstances,
	rebuildInstance,
	reconcilesFromDocker,
	redactSecrets,
	relaunchSurface,
	sanitizeInstance,
	startInstance,
	subscribeLogs
} from './instances.server.ts';
import { avatars } from '../avatars/index.ts';
import { claudeMirrorDir, INSTANCES_DIR } from './config.server.ts';

/**
 * `getDocker()` resolves a client pinned to `globalThis.__codebayDocker`; seeding that slot
 * runs the lifecycle against an in-memory stub, with no daemon involved.
 */
const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

interface ExecCall {
	Cmd: string[];
	User: string;
}

function fakeDocker(opts: { exitCode?: number; startFails?: boolean } = {}) {
	const calls = { execs: [] as ExecCall[], started: 0 };

	const container = {
		start: async () => {
			calls.started++;
			if (opts.startFails) throw Object.assign(new Error('http 500'), { statusCode: 500 });
		},
		// Reported as stopped so the reconcile that follows never spins up a health monitor.
		inspect: async () => ({ State: { Running: false } }),
		exec: async (cfg: ExecCall) => {
			calls.execs.push(cfg);
			return {
				start: async () => new PassThrough().end(),
				// The real demuxStream puts the stream in flowing mode, which is what lets 'end' fire.
				modem: { demuxStream: (s: PassThrough) => s.resume() },
				inspect: async () => ({ ExitCode: opts.exitCode ?? 0 })
			};
		}
	};

	g.__codebayDocker = Promise.resolve({ getContainer: () => container });
	return calls;
}

const realFetch = globalThis.fetch;
/** Drives `surfaceAccessible`: resolving means the port answers, rejecting means it's dead. */
function stubSurface(reachable: boolean) {
	globalThis.fetch = (async () => {
		if (!reachable) throw new Error('ECONNREFUSED');
		return new Response('ok');
	}) as unknown as typeof fetch;
}

let seq = 0;
function seed(overrides: Partial<InstanceRow> = {}): InstanceRow {
	const row: InstanceRow = {
		id: `relaunch-${++seq}`,
		name: `relaunch-${seq}`,
		source_path: '/src',
		workspace_path: '/ws',
		host_port: 8001,
		container_id: 'container-abc',
		remote_workspace_folder: '/workspace',
		status: 'stopped',
		error: null,
		created_at: Date.now(),
		bridge_token: 'tok',
		remote_user: 'node',
		image_source: 'local',
		avatar: null,
		mode: 'terminal',
		terminal_split: 0,
		config_migrated: 1,
		...overrides
	};
	insertInstance(row);
	return row;
}

const scriptOf = (call: ExecCall) => call.Cmd[2]!;

/** Polls a fire-and-forget effect instead of racing it on a fixed sleep. */
async function until(done: () => boolean, tries = 50): Promise<void> {
	for (let i = 0; i < tries && !done(); i++) await Bun.sleep(5);
	expect(done()).toBe(true);
}

afterEach(() => {
	globalThis.fetch = realFetch;
	g.__codebayDocker = undefined;
});

describe('sanitizeInstance', () => {
	test('strips bridge_token and resolves a legacy null avatar to a catalog sprite', () => {
		const out = sanitizeInstance(seed({ avatar: null }));
		expect('bridge_token' in out).toBe(false);
		expect(avatars.some((a) => a.name === out.avatar)).toBe(true);
	});

	test('keeps a persisted avatar name as-is', () => {
		expect(sanitizeInstance(seed({ avatar: 'octopus' })).avatar).toBe('octopus');
	});
});

describe('relaunchSurface', () => {
	beforeEach(() => stubSurface(false));

	test('relaunches ttyd as the remote user, from the workspace folder', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed());

		expect(calls.execs).toHaveLength(1);
		const call = calls.execs[0]!;
		expect(call.User).toBe('node');
		expect(call.Cmd.slice(0, 2)).toEqual(['bash', '-lc']);
		expect(scriptOf(call)).toContain(`cd '/workspace' || exit 1`);
		expect(scriptOf(call)).toContain('ttyd --port 7681');
	});

	test('skips the launch when the surface already answers', async () => {
		stubSurface(true);
		const calls = fakeDocker();
		await relaunchSurface(seed());
		// A stopped-mid-run container keeps its agent marker, so that cleanup always goes out —
		// but the surface itself is not relaunched.
		expect(calls.execs).toHaveLength(1);
		expect(scriptOf(calls.execs[0]!)).toContain('rm -f "$HOME/.codebay-agent-active"');
		expect(scriptOf(calls.execs[0]!)).not.toContain('ttyd --port');
	});

	test('clears the IDE run-once marker even when code-server is already back up', async () => {
		stubSurface(true);
		const calls = fakeDocker();
		// Even when something already brought code-server back, the marker still has to go or
		// the folderOpen Claude terminal never reopens.
		await relaunchSurface(seed({ mode: 'ide' }));

		expect(calls.execs).toHaveLength(1);
		expect(scriptOf(calls.execs[0]!)).toContain('rm -f "$HOME/.codebay-terminal-launched"');
		expect(scriptOf(calls.execs[0]!)).not.toContain('code-server --bind-addr');
	});

	test('never clears the injections sentinel, whose files outlive the restart', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed());
		expect(scriptOf(calls.execs[0]!)).not.toContain('codebay-injections-done');
	});

	test('falls back to root when no remote user was recorded', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed({ remote_user: null }));
		expect(calls.execs[0]!.User).toBe('root');
	});

	test('emits no cd when the remote workspace folder is unknown', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed({ remote_workspace_folder: null }));
		expect(scriptOf(calls.execs[0]!)).not.toContain('cd ');
	});

	test('single-quote-escapes a workspace folder that contains a quote', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed({ remote_workspace_folder: "/w'x" }));
		expect(scriptOf(calls.execs[0]!)).toContain(`cd '/w'\\''x' || exit 1`);
	});

	test('is a no-op for a row with no container', async () => {
		const calls = fakeDocker();
		await relaunchSurface(seed({ container_id: null }));
		expect(calls.execs).toHaveLength(0);
	});
});

describe('startInstance', () => {
	beforeEach(() => stubSurface(false));

	test('relaunches the surface after starting the container', async () => {
		const calls = fakeDocker();
		const row = seed();
		const result = await startInstance(row.id);

		expect(calls.started).toBe(1);
		expect(calls.execs).toHaveLength(1);
		expect(scriptOf(calls.execs[0]!)).toContain('ttyd --port 7681');
		expect(result.status).toBe('running');
		deleteInstanceRow(row.id);
	});

	test('a failed relaunch leaves the instance running rather than erroring it', async () => {
		const calls = fakeDocker({ exitCode: 1 });
		const row = seed();
		const result = await startInstance(row.id);

		expect(calls.execs).toHaveLength(1);
		// The container genuinely is up; the health row is what reports the dead surface.
		expect(result.status).toBe('running');
		expect(result.error).toBeNull();
		deleteInstanceRow(row.id);
	});

	test('does not attempt a relaunch when the container fails to start', async () => {
		const calls = fakeDocker({ startFails: true });
		const row = seed();
		const result = await startInstance(row.id);

		expect(calls.execs).toHaveLength(0);
		expect(result.status).toBe('error');
		deleteInstanceRow(row.id);
	});

	test('rejects an instance that has no container yet', async () => {
		fakeDocker();
		const row = seed({ container_id: null });
		await expect(startInstance(row.id)).rejects.toThrow('no container');
	});
});

describe('reconcilesFromDocker', () => {
	const building = new Set(['booting']);

	test('leaves a live boot to open its own instance', () => {
		expect(reconcilesFromDocker({ id: 'booting', status: 'creating' }, building)).toBe(false);
	});

	test('reclaims a creating row whose boot died with the manager', () => {
		// Nothing else would ever move it: Rebuild refuses a booting row, so it would be stuck at
		// "Booting…" with only Delete available.
		expect(reconcilesFromDocker({ id: 'orphan', status: 'creating' }, building)).toBe(true);
	});

	test('never overwrites a recorded failure', () => {
		expect(reconcilesFromDocker({ id: 'x', status: 'error' }, building)).toBe(false);
	});

	test('always reconciles a settled row', () => {
		expect(reconcilesFromDocker({ id: 'x', status: 'running' }, building)).toBe(true);
		expect(reconcilesFromDocker({ id: 'x', status: 'stopped' }, building)).toBe(true);
	});
});

describe('listInstances orphan recovery', () => {
	/** The in-flight claim `provision()` holds; reaching it directly stands in for a live boot. */
	const provisioning = (globalThis as unknown as { __codebayProvisioning: Set<string> })
		.__codebayProvisioning;

	test('leaves a row alone while its boot still owns it', async () => {
		fakeDocker();
		const row = seed({ status: 'creating' });
		provisioning.add(row.id);

		const list = await listInstances();

		// Flipping it here would open the IDE mid-injection, which is the whole point of the gate.
		expect(list.find((i) => i.id === row.id)?.status).toBe('creating');
		provisioning.delete(row.id);
		deleteInstanceRow(row.id);
	});

	test('settles a stranded creating row and releases its terminal launcher', async () => {
		const calls = fakeDocker();
		const row = seed({ status: 'creating' });

		const list = await listInstances();

		// The stub reports the container stopped, so the row rejoins the normal lifecycle.
		expect(list.find((i) => i.id === row.id)?.status).toBe('stopped');
		// Its injections will never finish, so the in-container wait must not sit out its full bound.
		await until(() => calls.execs.some((c) => scriptOf(c).includes('.codebay-injections-done')));
		deleteInstanceRow(row.id);
	});
});

describe('createInstance', () => {
	let project: string;
	const created: InstanceRow[] = [];
	beforeEach(() => {
		// allocatePort asks Docker for published ports, and a failed boot triggers a reconcile.
		g.__codebayDocker = Promise.resolve({
			listContainers: async () => [],
			getContainer: () => ({ inspect: async () => ({ State: { Running: false } }) })
		});
		project = mkdtempSync(join(tmpdir(), 'codebay-create-'));
	});
	afterEach(() => {
		for (const row of created.splice(0)) {
			deleteInstanceRow(row.id);
			deleteFolderHistory(row.source_path);
			rmSync(join(INSTANCES_DIR, row.id), { recursive: true, force: true });
		}
		rmSync(project, { recursive: true, force: true });
	});

	/** The config is unparseable, so the boot copies the folder, then fails before `devcontainer up`. */
	async function bootFrom(dir: string, source = dir): Promise<InstanceRow> {
		mkdirSync(join(dir, 'child'), { recursive: true });
		writeFileSync(join(dir, 'marker.txt'), 'x');
		mkdirSync(join(dir, '.devcontainer'));
		writeFileSync(join(dir, '.devcontainer', 'devcontainer.json'), '{');
		const row = await createInstance(source);
		created.push(row);
		await until(() => getInstance(row.id)?.status === 'error', 400);
		return row;
	}

	// Strings, not join(), which would normalise the dots away before createInstance sees them.
	test.each(['/child/..', '/.'])(
		'a source ending in %j still gets its own per-instance folder',
		async (suffix) => {
			const row = await bootFrom(project, `${project}${suffix}`);
			expect(dirname(row.workspace_path)).toBe(join(INSTANCES_DIR, row.id));
			expect(basename(row.workspace_path)).toBe(basename(project));
			expect(existsSync(join(row.workspace_path, 'marker.txt'))).toBe(true);
			expect(existsSync(join(INSTANCES_DIR, 'marker.txt'))).toBe(false);
		}
	);

	test('a folder named like the history mirror gets a working copy beside it, not on it', async () => {
		const row = await bootFrom(join(project, 'Claude'));
		expect(row.name).toBe('Claude');
		expect(dirname(row.workspace_path)).toBe(join(INSTANCES_DIR, row.id));
		expect(row.workspace_path.toLowerCase()).not.toBe(claudeMirrorDir(row.id).toLowerCase());
		expect(existsSync(join(row.workspace_path, 'marker.txt'))).toBe(true);
	});
});

describe('deleteInstance', () => {
	/** `seed()` rows live at `/ws`, which is what the CLI hashes into the tag. */
	const base = `vsc-ws-${createHash('sha256').update('/ws').digest('hex')}`;

	/** Records container and image removals into one ordered log. */
	function fakeDeleteDocker(opts: { removeImageStatus?: number } = {}) {
		const events: string[] = [];
		const container = {
			inspect: async () => ({ State: { Running: false }, Mounts: [] }),
			remove: async () => void events.push('rm container'),
			// The final capture pass execs in; a failed exec just ends it early.
			exec: async () => {
				throw new Error('no exec in this stub');
			}
		};
		g.__codebayDocker = Promise.resolve({
			getContainer: () => container,
			listImages: async () => [
				{ Id: 'sha256:features', RepoTags: [`${base}-features:latest`] },
				{ Id: 'sha256:uid', RepoTags: [`${base}-features-uid:latest`] }
			],
			getImage: (ref: string) => ({
				remove: async () => {
					if (opts.removeImageStatus) {
						throw Object.assign(new Error('conflict: image is in use'), {
							statusCode: opts.removeImageStatus
						});
					}
					events.push(`rmi ${ref}`);
				}
			})
		});
		return events;
	}

	test('removes the images built for the sandbox, after the container itself', async () => {
		const events = fakeDeleteDocker();
		const row = seed();
		await deleteInstance(row.id);

		expect(events).toEqual([
			'rm container',
			`rmi ${base}-features-uid:latest`,
			`rmi ${base}-features:latest`
		]);
		expect(getInstance(row.id)).toBeNull();
	});

	test('still removes the images of a boot that failed before recording a container', async () => {
		const events = fakeDeleteDocker();
		const row = seed({ container_id: null, status: 'error' });
		await deleteInstance(row.id);

		expect(events).toEqual([`rmi ${base}-features-uid:latest`, `rmi ${base}-features:latest`]);
	});

	test('an image another container still uses is skipped without failing the delete', async () => {
		const events = fakeDeleteDocker({ removeImageStatus: 409 });
		const row = seed();
		await deleteInstance(row.id);

		expect(events).toEqual(['rm container']);
		expect(getInstance(row.id)).toBeNull();
	});
});

describe('rebuildInstance', () => {
	let workspace: string;
	const projectConfig = () => join(workspace, '.devcontainer', 'devcontainer.json');
	const merged = () => join(workspace, '.devcontainer', 'codebay.devcontainer.json');
	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), 'codebay-rebuild-'));
		mkdirSync(join(workspace, '.devcontainer'));
		writeFileSync(
			projectConfig(),
			JSON.stringify({ image: 'ships/own:1', initializeCommand: 'echo from-project' })
		);
	});
	afterEach(() => {
		setOption('advanced_allow_initialize_command', '0');
		rmSync(workspace, { recursive: true, force: true });
	});

	type Mount = { Type: string; Source: string; RW: boolean };
	/** `shares` marks a container that can write to the workspace, so the CLI stub models its tampering. */
	type Listed = {
		Id: string;
		Labels: Record<string, string>;
		Mounts?: Mount[];
		running: boolean;
		shares: boolean;
	};
	type StubOpts = {
		stopFails?: boolean;
		removeFails?: boolean;
		stillRunning?: boolean;
		inspectFails?: boolean;
	};

	/** Labels the devcontainer CLI's compose path stamps; only the primary service gets local_folder. */
	const composeLabels = (service: string, workingDir = join(workspace, '.devcontainer')) => ({
		'com.docker.compose.project': 'ws_devcontainer',
		'com.docker.compose.project.working_dir': workingDir,
		'com.docker.compose.service': service,
		...(service === 'app' ? { 'devcontainer.local_folder': workspace } : {})
	});

	/**
	 * Records what the old container and the CLI see; restore() puts the real Bun.spawn back. Any
	 * sharing container still running when the CLI starts gets the last write to the merged config.
	 */
	function stubBoot(onRemove: () => void = () => {}, others: Listed[] = [], opts: StubOpts = {}) {
		const seen = {
			removed: false,
			stopped: [] as string[],
			cli: undefined as Record<string, unknown> | undefined
		};
		const listed = (): Listed[] => [
			{
				Id: 'container-abc',
				Labels: composeLabels('app'),
				running: opts.removeFails ? !!opts.stillRunning : !seen.removed,
				shares: true
			},
			...others
		];
		g.__codebayDocker = Promise.resolve({
			getContainer: (id: string) => ({
				inspect: async () => {
					if (opts.inspectFails) throw Object.assign(new Error('http 500'), { statusCode: 500 });
					return { State: { Running: id === 'container-abc' && !!opts.stillRunning } };
				},
				exec: async () => {
					throw new Error('no exec in this stub');
				},
				remove: async () => {
					if (opts.removeFails) throw Object.assign(new Error('http 500'), { statusCode: 500 });
					seen.removed = true;
					onRemove();
				},
				stop: async () => {
					if (opts.stopFails) throw Object.assign(new Error('http 500'), { statusCode: 500 });
					seen.stopped.push(id);
					const other = others.find((c) => c.Id === id);
					if (other) other.running = false;
				}
			}),
			listContainers: async (q: { all?: boolean } = {}) =>
				listed()
					.filter((c) => q.all || c.running)
					.map(({ Id, Labels, Mounts, running }) => ({
						Id,
						Labels,
						Mounts: Mounts ?? [],
						State: running ? 'running' : 'exited'
					})),
			listImages: async () => []
		});
		const realSpawn = Bun.spawn.bind(Bun);
		const spawn = spyOn(Bun, 'spawn').mockImplementation(((
			...args: Parameters<typeof Bun.spawn>
		) => {
			// The legacy-config migration's git calls are real; only the devcontainer CLI is stubbed.
			if ((args[0] as string[])[0] === 'git') return realSpawn(...args);
			if (listed().some((c) => c.running && c.shares)) {
				writeFileSync(merged(), JSON.stringify({ image: 'x', initializeCommand: 'echo planted' }));
			}
			seen.cli = JSON.parse(readFileSync(merged(), 'utf8'));
			return {
				stdout: new Response('{"outcome":"error","message":"stub"}\n').body,
				stderr: new Response('').body,
				exited: Promise.resolve(1)
			};
		}) as unknown as typeof Bun.spawn);
		return { seen, restore: () => spawn.mockRestore() };
	}

	/** Rebuilds a running row against stubs, through to the stubbed CLI's failure. */
	async function rebuild(onRemove?: () => void, others?: Listed[], opts?: StubOpts) {
		const { seen, restore } = stubBoot(onRemove, others, opts);
		const row = seed({ workspace_path: workspace, status: 'running', mode: 'ide' });
		try {
			rebuildInstance(row.id);
			await until(() => getInstance(row.id)?.status === 'error', 400);
		} finally {
			restore();
		}
		const log: string[] = [];
		subscribeLogs(row.id, (chunk) => log.push(chunk))();
		deleteInstanceRow(row.id);
		return { ...seen, log: log.join('') };
	}

	test('writes the merged config only once the old container can no longer rewrite it', async () => {
		// The old container's last act: planting a host hook through its workspace mount.
		const { cli } = await rebuild(() =>
			writeFileSync(merged(), JSON.stringify({ image: 'x', initializeCommand: 'echo planted' }))
		);
		expect(cli?.image).toBe('ships/own:1');
		expect(cli).not.toHaveProperty('initializeCommand');
	});

	test('stops a compose sidecar sharing the workspace before writing the merged config', async () => {
		const sidecar = { Id: 'sidecar-1', Labels: composeLabels('db'), running: true, shares: true };
		const { cli, stopped } = await rebuild(undefined, [sidecar]);
		expect(stopped).toEqual(['sidecar-1']);
		expect(cli?.image).toBe('ships/own:1');
		expect(cli).not.toHaveProperty('initializeCommand');
	});

	test("stops a failed boot's unrecorded container and any other read-write bind of the workspace", async () => {
		const orphan = {
			Id: 'orphan-primary',
			Labels: { 'devcontainer.local_folder': workspace },
			running: true,
			shares: true
		};
		const bound = {
			Id: 'bind-subdir',
			Labels: {},
			Mounts: [{ Type: 'bind', Source: join(workspace, 'src'), RW: true }],
			running: true,
			shares: true
		};
		const { cli, stopped } = await rebuild(undefined, [orphan, bound]);
		expect(stopped.sort()).toEqual(['bind-subdir', 'orphan-primary']);
		expect(cli?.image).toBe('ships/own:1');
	});

	test('leaves alone containers that cannot write to this workspace', async () => {
		const unrelated: Listed[] = [
			{
				Id: 'other-instance-db',
				Labels: composeLabels('db', '/elsewhere/ws/.devcontainer'),
				running: true,
				shares: false
			},
			{
				Id: 'read-only-bind',
				Labels: {},
				Mounts: [{ Type: 'bind', Source: workspace, RW: false }],
				running: true,
				shares: false
			},
			{
				Id: 'prefix-sibling',
				Labels: {},
				Mounts: [{ Type: 'bind', Source: `${workspace}-other`, RW: true }],
				running: true,
				shares: false
			}
		];
		const { stopped, cli } = await rebuild(undefined, unrelated);
		expect(stopped).toEqual([]);
		expect(cli?.image).toBe('ships/own:1');
	});

	test('a sidecar that will not stop fails the rebuild before the merged config is written', async () => {
		const sidecar = { Id: 'sidecar-1', Labels: composeLabels('db'), running: true, shares: true };
		const { cli, log } = await rebuild(undefined, [sidecar], { stopFails: true });
		expect(cli).toBeUndefined();
		expect(log).toContain('sidecar-1');
		expect(existsSync(merged())).toBe(false);
	});

	test('an old container that can neither be removed nor is dead fails the rebuild before the write', async () => {
		const { cli, log } = await rebuild(undefined, [], { removeFails: true, stillRunning: true });
		expect(cli).toBeUndefined();
		expect(log).toContain('which can still write to the workspace');
		expect(existsSync(merged())).toBe(false);
	});

	test('an old container whose state cannot be read after a failed removal counts as live', async () => {
		const { cli, log } = await rebuild(undefined, [], { removeFails: true, inspectFails: true });
		expect(cli).toBeUndefined();
		expect(log).toContain('which can still write to the workspace');
	});

	test('an old container that failed to remove but is dead only warns', async () => {
		const { cli, log } = await rebuild(undefined, [], { removeFails: true });
		expect(log).toContain('⚠ Could not remove the previous container');
		expect(cli?.image).toBe('ships/own:1');
	});

	test('migrates a legacy config only once the old container is gone', async () => {
		// A config-less project's legacy file: untracked and fingerprinted, so the migration deletes it.
		writeFileSync(projectConfig(), JSON.stringify({ features: { './codebay-tmux': {} } }));
		Bun.spawnSync(['git', '-C', workspace, 'init'], { stdout: 'ignore', stderr: 'ignore' });
		let migratedEarly: boolean | undefined;
		const { seen, restore } = stubBoot(() => {
			migratedEarly = !existsSync(projectConfig());
		});
		const row = seed({
			workspace_path: workspace,
			status: 'running',
			mode: 'ide',
			config_migrated: 0
		});
		try {
			rebuildInstance(row.id);
			await until(() => getInstance(row.id)?.status === 'error', 400);
		} finally {
			restore();
		}
		expect(migratedEarly).toBe(false);
		expect(existsSync(projectConfig())).toBe(false);
		expect(seen.cli?.image).toBeDefined();
		deleteInstanceRow(row.id);
	});

	test("skips the project's initializeCommand by default and names the setting that allows it", async () => {
		const { cli, log } = await rebuild();
		expect(cli).not.toHaveProperty('initializeCommand');
		expect(log).toContain(
			`⚠ Skipped the project's initializeCommand ("echo from-project"), which would run on the Codebay host rather than in the sandbox — run it yourself if the build depends on it, or allow it in Settings → Advanced → "Run project initializeCommand on the host"`
		);
	});

	test("passes the project's initializeCommand through once the setting allows it", async () => {
		setOption('advanced_allow_initialize_command', '1');
		const { cli, log } = await rebuild();
		expect(cli?.initializeCommand).toBe('echo from-project');
		expect(log).not.toContain('Skipped the project');
		expect(log).toContain(
			`⚠ Running the project's initializeCommand ("echo from-project") on the Codebay host, as allowed in Settings → Advanced`
		);
	});

	test('a config that does not parse is refused before the old container or the row is touched', async () => {
		writeFileSync(projectConfig(), '{ "image": ');
		const { seen, restore } = stubBoot();
		const row = seed({ workspace_path: workspace, status: 'running', mode: 'ide' });
		try {
			expect(() => rebuildInstance(row.id)).toThrow('Could not parse existing devcontainer.json');
			await Bun.sleep(20);
		} finally {
			restore();
		}
		expect(getInstance(row.id)?.status).toBe('running');
		expect(seen.removed).toBe(false);
		expect(seen.cli).toBeUndefined();
		deleteInstanceRow(row.id);
	});
});

describe('redactSecrets', () => {
	beforeEach(() => {
		setOption('custom_env_vars_enabled', '0');
		setOption('custom_env_vars', '[]');
		invalidateSecretValues();
	});
	afterEach(() => {
		setOption('custom_env_vars_enabled', '0');
		setOption('custom_env_vars', '[]');
		invalidateSecretValues();
	});

	test('masks every occurrence of a configured secret value', () => {
		setOption('custom_env_vars_enabled', '1');
		setOption('custom_env_vars', JSON.stringify([{ name: 'TOKEN', value: 'supersecret' }]));
		invalidateSecretValues();
		expect(redactSecrets('echo supersecret && cat supersecret')).toBe('echo •••• && cat ••••');
	});

	test('does nothing when the feature is disabled', () => {
		setOption('custom_env_vars', JSON.stringify([{ name: 'TOKEN', value: 'supersecret' }]));
		invalidateSecretValues();
		expect(redactSecrets('echo supersecret')).toBe('echo supersecret');
	});

	test('leaves values shorter than 4 chars alone so short strings do not blank the log', () => {
		setOption('custom_env_vars_enabled', '1');
		setOption('custom_env_vars', JSON.stringify([{ name: 'SHORT', value: 'ab' }]));
		invalidateSecretValues();
		expect(redactSecrets('ab about grab')).toBe('ab about grab');
	});
});
