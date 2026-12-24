import { createHash } from 'node:crypto';
import { getDocker, resetDocker } from './docker-client.server.ts';

function statusOf(err: unknown): number | undefined {
	return (err as { statusCode?: number })?.statusCode;
}

export async function dockerAvailable(): Promise<boolean> {
	try {
		await (await getDocker()).ping();
		return true;
	} catch {
		// Re-resolve on the next probe, in case the daemon moved or switched context.
		resetDocker();
		return false;
	}
}

/** The daemon's arch, not the host's — images are pulled for the daemon, which may be a VM. */
export async function dockerArch(): Promise<string | null> {
	try {
		const arch = (await (await getDocker()).version()).Arch;
		return arch || null;
	} catch {
		return null;
	}
}

/** Errs towards live, unlike `isRunning`: a caller about to write the workspace may only trust a definite no. */
export async function mayBeLive(containerId: string): Promise<boolean> {
	try {
		const state = (await (await getDocker()).getContainer(containerId).inspect()).State;
		return state?.Running === true || state?.Restarting === true;
	} catch (err) {
		return statusOf(err) !== 404;
	}
}

export async function isRunning(containerId: string): Promise<boolean> {
	try {
		const info = await (await getDocker()).getContainer(containerId).inspect();
		return info.State?.Running === true;
	} catch {
		return false; // missing container (404) or daemon unreachable
	}
}

/** A running container's `State.StartedAt`, which changes on every start — including ones Codebay didn't perform. */
export async function runningSince(containerId: string): Promise<string | null> {
	try {
		const info = await (await getDocker()).getContainer(containerId).inspect();
		return info.State?.Running === true ? (info.State.StartedAt ?? '') : null;
	} catch {
		return null; // missing container (404) or daemon unreachable
	}
}

/** Reads Docker's live binding table, so it reflects what's actually exposed. */
export async function publishedContainerPorts(containerId: string): Promise<number[]> {
	let ports: Record<string, { HostPort?: string }[] | null>;
	try {
		const info = await (await getDocker()).getContainer(containerId).inspect();
		ports = (info.NetworkSettings?.Ports ?? {}) as Record<string, { HostPort?: string }[] | null>;
	} catch {
		return [];
	}
	const open = new Set<number>();
	for (const [key, bindings] of Object.entries(ports)) {
		if (!bindings || bindings.length === 0) continue; // exposed but not published
		const port = Number.parseInt(key, 10); // "3000/tcp" → 3000
		if (Number.isInteger(port) && port > 0) open.add(port);
	}
	return [...open];
}

/**
 * Covers containers codebay has no DB row for, which would otherwise get their port
 * handed out twice. Stopped containers don't hold a bind, hence the running-only default.
 */
export async function hostPortsInUse(): Promise<number[]> {
	try {
		const containers = await (await getDocker()).listContainers();
		const ports = new Set<number>();
		for (const c of containers) {
			for (const p of c.Ports ?? []) {
				if (p.PublicPort) ports.add(p.PublicPort);
			}
		}
		return [...ports];
	} catch {
		return [];
	}
}

/** Goes through the raw modem because dockerode has no helper for `/build/prune`. */
export async function pruneBuildCache(): Promise<{ spaceReclaimed: number }> {
	const docker = await getDocker();
	const data = await new Promise<{ SpaceReclaimed?: number } | undefined>((resolve, reject) =>
		docker.modem.dial(
			{
				path: '/build/prune?all=true',
				method: 'POST',
				statusCodes: { 200: true, 500: 'server error' }
			},
			(err: unknown, res: unknown) =>
				err ? reject(err) : resolve(res as { SpaceReclaimed?: number } | undefined)
		)
	);
	return { spaceReclaimed: data?.SpaceReclaimed ?? 0 };
}

export async function startContainer(containerId: string): Promise<boolean> {
	try {
		await (await getDocker()).getContainer(containerId).start();
		return true;
	} catch (err) {
		return statusOf(err) === 304; // already started
	}
}

export async function stopContainer(containerId: string): Promise<boolean> {
	try {
		await (await getDocker()).getContainer(containerId).stop();
		return true;
	} catch (err) {
		return statusOf(err) === 304; // already stopped
	}
}

const LOCAL_FOLDER = 'devcontainer.local_folder';
const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_WORKING_DIR = 'com.docker.compose.project.working_dir';
const LIVE_STATES = new Set(['running', 'restarting', 'paused']);
// Capped because a compose service's stop_grace_period, which the workspace controls, applies otherwise.
const SWEEP_STOP_SECONDS = 10;

/** The CLI lowercases a Windows drive letter in its labels, and Windows paths ignore case anyway. */
function pathKey(path: string): string {
	return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

/** The project name alone collides across instances of the same repo (`<folder>_devcontainer`). */
function composeKey(labels: Record<string, string> | undefined): string | null {
	const project = labels?.[COMPOSE_PROJECT];
	const workingDir = labels?.[COMPOSE_WORKING_DIR];
	return project && workingDir ? `${project}\0${pathKey(workingDir)}` : null;
}

/**
 * Covers a failed boot's unrecorded primary, compose sidecars and any other read-write bind of the
 * workspace, leaving `exceptId` to the caller; sidecars also match by label, since a bind's source
 * can be reported in Docker Desktop's own path form or hide behind a named volume.
 */
export async function stopWorkspaceContainers(
	workspacePath: string,
	exceptId: string | null
): Promise<string[]> {
	const docker = await getDocker();
	const all = await docker.listContainers({ all: true });
	const root = pathKey(workspacePath);
	const inside = (path: string | undefined) => {
		if (!path) return false;
		const key = pathKey(path);
		return key === root || key.startsWith(`${root}/`);
	};
	const ours = all.filter((c) => {
		const folder = c.Labels?.[LOCAL_FOLDER];
		return folder !== undefined && pathKey(folder) === root;
	});
	const projects = new Set(ours.map((c) => composeKey(c.Labels)));
	projects.delete(null);
	// Only the primary carries LOCAL_FOLDER, so once it is gone its sidecars are found by where they were composed.
	const composedHere = (c: (typeof all)[number]) => inside(c.Labels?.[COMPOSE_WORKING_DIR]);
	const bindsWorkspace = (c: (typeof all)[number]) =>
		(c.Mounts ?? []).some((m) => m.Type === 'bind' && m.RW && inside(m.Source));
	const targets = all.filter(
		(c) =>
			c.Id !== exceptId &&
			LIVE_STATES.has(c.State) &&
			(ours.includes(c) ||
				projects.has(composeKey(c.Labels)) ||
				composedHere(c) ||
				bindsWorkspace(c))
	);
	const failed: string[] = [];
	await Promise.all(
		targets.map(async ({ Id: id }) => {
			try {
				await docker.getContainer(id).stop({ t: SWEEP_STOP_SECONDS });
			} catch (err) {
				// Already stopped (304) or already gone (404) is the outcome we wanted.
				if (statusOf(err) !== 304 && statusOf(err) !== 404) failed.push(id.slice(0, 12));
			}
		})
	);
	return failed;
}

/** Rebuild-safe removal: volumes survive — the CLI's `--remove-existing-container` is a plain `docker rm -f`, no `-v`. */
export async function removeContainerOnly(containerId: string): Promise<boolean> {
	try {
		await (await getDocker()).getContainer(containerId).remove({ force: true });
		return true;
	} catch (err) {
		return statusOf(err) === 404; // already absent counts as success
	}
}

/** Named volumes must be listed before removal and dropped by hand — the engine never reaps them. */
export async function removeContainer(containerId: string): Promise<boolean> {
	const docker = await getDocker();
	const container = docker.getContainer(containerId);

	let volumeNames: string[];
	try {
		const info = await container.inspect();
		volumeNames = (info.Mounts ?? [])
			.filter((m) => m.Type === 'volume' && m.Name)
			.map((m) => m.Name!);
	} catch (err) {
		if (statusOf(err) !== 404) throw err;
		return true; // no such container — nothing to clean up
	}

	try {
		await container.remove({ force: true, v: true });
	} catch (err) {
		if (statusOf(err) !== 404) return false; // already absent counts as success
	}

	for (const name of volumeNames) {
		try {
			await docker.getVolume(name).remove({ force: true });
		} catch {
			// Already dropped by `v: true` (404) or still shared with another container (409).
		}
	}
	return true;
}

export type BuiltImage = { tag: string; id: string };

/**
 * `devcontainer up` tags every build `vsc-<folder>-<sha256 of the workspace path>` (plus `-features`/`-uid`
 * layers), so the hash pins a tag to this one sandbox even when no container was ever recorded for it.
 */
export async function builtImages(workspacePath: string): Promise<BuiltImage[]> {
	const hash = createHash('sha256').update(workspacePath).digest('hex');
	const ours = new RegExp(`^vsc-.*${hash}(?:-features)?(?:-uid)?:latest$`);
	try {
		const docker = await getDocker();
		const images = await docker.listImages({ filters: { reference: [`vsc-*${hash}*`] } });
		return (
			images
				.flatMap((image) =>
					(image.RepoTags ?? []).filter((t) => ours.test(t)).map((tag) => ({ tag, id: image.Id }))
				)
				// A child's tag extends its parent's, and the classic builder won't remove a parent under a child.
				.sort((a, b) => b.tag.length - a.tag.length)
		);
	} catch {
		return [];
	}
}

/** Never forced, so Docker itself refuses (409) an image another container still runs on. */
export async function removeImages(
	refs: string[],
	opts: { untaggedOnly?: boolean } = {}
): Promise<string[]> {
	const kept: string[] = [];
	for (const ref of refs) {
		try {
			const image = (await getDocker()).getImage(ref);
			if (opts.untaggedOnly) {
				const tags = (await image.inspect()).RepoTags ?? [];
				if (tags.some((t) => t !== '<none>:<none>')) continue;
			}
			await image.remove();
		} catch (err) {
			if (statusOf(err) !== 404) kept.push(`${ref}: ${(err as Error).message}`);
		}
	}
	return kept;
}

/** Only the old IDs a rebuild left nameless, and by ID, since no tag reaches them any more. */
export function removeOrphanedImages(stale: BuiltImage[]): Promise<string[]> {
	return removeImages(
		stale.map((i) => i.id),
		{ untaggedOnly: true }
	);
}
