import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	builtImages,
	hostPortsInUse,
	removeContainer,
	removeContainerOnly,
	removeImages,
	removeOrphanedImages,
	stopWorkspaceContainers
} from './docker.server.ts';

/**
 * `getDocker()` resolves a dockerode client pinned to `globalThis.__codebayDocker`.
 * We seed that slot with a fake client so `removeContainer` runs against an
 * in-memory stub — no real daemon involved.
 */
const g = globalThis as unknown as { __codebayDocker?: Promise<unknown> };

type Mount = { Type: string; Name?: string };
type VolumeStub = { remove: (opts?: unknown) => Promise<unknown> };

/** Build a fake dockerode client and record the calls made against it. */
function fakeDocker(opts: {
	mounts?: Mount[];
	inspectStatus?: number; // reject inspect() with this HTTP status
	removeStatus?: number; // reject container.remove() with this HTTP status
	volumeRemove?: (name: string) => Promise<unknown>; // per-volume remove behavior
}) {
	const calls = {
		removeOpts: undefined as unknown,
		volumesRemoved: [] as string[]
	};
	const err = (status: number) =>
		Object.assign(new Error(`http ${status}`), { statusCode: status });

	const container = {
		inspect: async () => {
			if (opts.inspectStatus) throw err(opts.inspectStatus);
			return { Mounts: opts.mounts ?? [] };
		},
		remove: async (o: unknown) => {
			calls.removeOpts = o;
			if (opts.removeStatus) throw err(opts.removeStatus);
		}
	};

	const docker = {
		getContainer: (_id: string) => container,
		getVolume: (name: string): VolumeStub => ({
			remove: async () => {
				calls.volumesRemoved.push(name);
				if (opts.volumeRemove) return opts.volumeRemove(name);
				return undefined;
			}
		})
	};

	g.__codebayDocker = Promise.resolve(docker);
	return calls;
}

describe('removeContainer', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	test('removes the container with force + v (drops anonymous volumes)', async () => {
		const calls = fakeDocker({ mounts: [] });
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.removeOpts).toEqual({ force: true, v: true });
	});

	test('removes named volumes but skips bind mounts', async () => {
		const calls = fakeDocker({
			mounts: [
				{ Type: 'volume', Name: 'named-vol' },
				{ Type: 'bind', Source: '/host/workspace' } as Mount,
				{ Type: 'volume', Name: 'other-vol' }
			]
		});
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.volumesRemoved.sort()).toEqual(['named-vol', 'other-vol']);
	});

	test('ignores volumes with no Name', async () => {
		const calls = fakeDocker({ mounts: [{ Type: 'volume' }] });
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.volumesRemoved).toEqual([]);
	});

	test('still succeeds when a volume remove rejects (404/409)', async () => {
		const calls = fakeDocker({
			mounts: [{ Type: 'volume', Name: 'gone' }],
			volumeRemove: async () => {
				throw Object.assign(new Error('conflict'), { statusCode: 409 });
			}
		});
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.volumesRemoved).toEqual(['gone']);
	});

	test('treats an already-absent container (inspect 404) as success, no volume work', async () => {
		const calls = fakeDocker({ inspectStatus: 404, mounts: [{ Type: 'volume', Name: 'x' }] });
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.removeOpts).toBeUndefined(); // never reached remove()
		expect(calls.volumesRemoved).toEqual([]);
	});

	test('treats a remove-time 404 as success and still cleans named volumes', async () => {
		const calls = fakeDocker({
			mounts: [{ Type: 'volume', Name: 'v1' }],
			removeStatus: 404
		});
		expect(await removeContainer('c1')).toBe(true);
		expect(calls.volumesRemoved).toEqual(['v1']);
	});
});

describe('removeContainerOnly', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	test('never passes v — a rebuild must not destroy the container’s anonymous volumes', async () => {
		const calls = fakeDocker({});
		expect(await removeContainerOnly('c1')).toBe(true);
		// The CLI's own --remove-existing-container is `docker rm -f` without -v; match it exactly.
		expect(calls.removeOpts).toEqual({ force: true });
	});

	test('treats an already-absent container (404) as success', async () => {
		fakeDocker({ removeStatus: 404 });
		expect(await removeContainerOnly('c1')).toBe(true);
	});

	test('reports failure on any other daemon error so the caller can warn', async () => {
		fakeDocker({ removeStatus: 500 });
		expect(await removeContainerOnly('c1')).toBe(false);
	});
});

describe('hostPortsInUse', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	test('collects published host ports across every running container, deduped', async () => {
		g.__codebayDocker = Promise.resolve({
			listContainers: async () => [
				{ Ports: [{ PrivatePort: 8080, PublicPort: 8001, Type: 'tcp' }] },
				{
					Ports: [
						{ PrivatePort: 3333, PublicPort: 8002, Type: 'tcp' },
						{ PrivatePort: 8080, PublicPort: 8001, Type: 'tcp' } // dup, e.g. seen on two networks
					]
				}
			]
		});
		expect((await hostPortsInUse()).sort()).toEqual([8001, 8002]);
	});

	test('skips exposed-but-not-published ports (no PublicPort)', async () => {
		g.__codebayDocker = Promise.resolve({
			listContainers: async () => [{ Ports: [{ PrivatePort: 8080, Type: 'tcp' }] }]
		});
		expect(await hostPortsInUse()).toEqual([]);
	});

	test('returns [] when a container has no Ports field', async () => {
		g.__codebayDocker = Promise.resolve({ listContainers: async () => [{}] });
		expect(await hostPortsInUse()).toEqual([]);
	});

	test('returns [] when the daemon is unreachable', async () => {
		g.__codebayDocker = Promise.resolve({
			listContainers: async () => {
				throw new Error('connect ECONNREFUSED');
			}
		});
		expect(await hostPortsInUse()).toEqual([]);
	});
});

const BASE = `vsc-ws-${'a'.repeat(64)}`;
const httpErr = (status: number) =>
	Object.assign(new Error(`http ${status}`), { statusCode: status });

/** A fake image store: `images` maps a ref (tag or id) to its inspect result; `removeFails` rejects removal. */
function fakeImages(opts: {
	images?: Record<string, { Id: string; RepoTags?: string[] }>;
	removeFails?: Record<string, number>;
}) {
	const removed: string[] = [];
	g.__codebayDocker = Promise.resolve({
		getImage: (ref: string) => ({
			inspect: async () => {
				const image = opts.images?.[ref];
				if (!image) throw httpErr(404);
				return image;
			},
			remove: async () => {
				const status = opts.removeFails?.[ref];
				if (status) throw httpErr(status);
				removed.push(ref);
			}
		})
	});
	return removed;
}

describe('builtImages', () => {
	const WS = '/data/instances/abc/proj';
	const OURS = `vsc-proj-${createHash('sha256').update(WS).digest('hex')}`;
	const OTHER = `vsc-proj-${createHash('sha256').update('/data/instances/xyz/proj').digest('hex')}`;

	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	/** Ignores the daemon-side filter, so the client-side match is what the assertions exercise. */
	function fakeList(images: { Id: string; RepoTags?: string[] }[]) {
		const filters: unknown[] = [];
		g.__codebayDocker = Promise.resolve({
			listImages: async (opts: { filters: unknown }) => {
				filters.push(opts.filters);
				return images;
			}
		});
		return filters;
	}

	test('lists only the workspace-hash chain, children before parents', async () => {
		const filters = fakeList([
			{ Id: 'sha256:base', RepoTags: [`${OURS}:latest`] },
			{ Id: 'sha256:features', RepoTags: [`${OURS}-features:latest`] },
			{ Id: 'sha256:uid', RepoTags: [`${OURS}-features-uid:latest`] }
		]);
		expect(await builtImages(WS)).toEqual([
			{ tag: `${OURS}-features-uid:latest`, id: 'sha256:uid' },
			{ tag: `${OURS}-features:latest`, id: 'sha256:features' },
			{ tag: `${OURS}:latest`, id: 'sha256:base' }
		]);
		expect(filters).toEqual([{ reference: [`vsc-*${OURS.slice('vsc-proj-'.length)}*`] }]);
	});

	test('never claims another sandbox, a pulled image, or a foreign tag on our image', async () => {
		fakeList([
			{ Id: 'sha256:other', RepoTags: [`${OTHER}-features-uid:latest`] },
			{ Id: 'sha256:base', RepoTags: ['mcr.microsoft.com/devcontainers/base:debian'] },
			{
				Id: 'sha256:mine',
				RepoTags: [`${OURS}-features:latest`, `someone/${OURS}-features:latest`, 'keep:me']
			},
			{ Id: 'sha256:dangling', RepoTags: [] },
			{ Id: 'sha256:odd', RepoTags: [`${OURS}-extra:latest`] }
		]);
		expect(await builtImages(WS)).toEqual([{ tag: `${OURS}-features:latest`, id: 'sha256:mine' }]);
	});

	test('returns [] when the daemon is unreachable', async () => {
		g.__codebayDocker = Promise.resolve({
			listImages: async () => {
				throw new Error('connect ECONNREFUSED');
			}
		});
		expect(await builtImages(WS)).toEqual([]);
	});
});

describe('removeImages', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	test('removes every ref, treating an already-absent image as done', async () => {
		const removed = fakeImages({ removeFails: { gone: 404 } });
		expect(await removeImages(['a', 'gone', 'b'])).toEqual([]);
		expect(removed).toEqual(['a', 'b']);
	});

	test('keeps an image still in use (409) and reports why, without throwing', async () => {
		const removed = fakeImages({ removeFails: { shared: 409 } });
		const kept = await removeImages(['shared', 'mine']);
		expect(removed).toEqual(['mine']);
		expect(kept).toEqual(['shared: http 409']);
	});

	test('reports a daemon that is unreachable instead of throwing', async () => {
		g.__codebayDocker = Promise.reject(new Error('connect ECONNREFUSED'));
		expect(await removeImages(['a'])).toEqual(['a: connect ECONNREFUSED']);
	});

	test('untaggedOnly spares an image a tag still points at', async () => {
		const removed = fakeImages({
			images: {
				'sha256:old': { Id: 'sha256:old', RepoTags: [] },
				'sha256:legacy': { Id: 'sha256:legacy', RepoTags: ['<none>:<none>'] },
				'sha256:reused': { Id: 'sha256:reused', RepoTags: [`${BASE}-features:latest`] }
			}
		});
		const ids = ['sha256:old', 'sha256:legacy', 'sha256:reused'];
		expect(await removeImages(ids, { untaggedOnly: true })).toEqual([]);
		expect(removed).toEqual(['sha256:old', 'sha256:legacy']);
	});
});

describe('removeOrphanedImages', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	test('removes by ID only the old images the rebuild left untagged', async () => {
		const removed = fakeImages({
			images: {
				'sha256:old': { Id: 'sha256:old', RepoTags: [] },
				// A cache hit re-tags the very same image, which must survive.
				'sha256:reused': { Id: 'sha256:reused', RepoTags: [`${BASE}-features:latest`] }
			}
		});
		const stale = [
			{ tag: `${BASE}-features-uid:latest`, id: 'sha256:old' },
			{ tag: `${BASE}-features:latest`, id: 'sha256:reused' }
		];
		expect(await removeOrphanedImages(stale)).toEqual([]);
		expect(removed).toEqual(['sha256:old']);
	});
});

describe('stopWorkspaceContainers', () => {
	afterEach(() => {
		g.__codebayDocker = undefined;
	});

	const ws = '/data/instances/abc/ws';
	/** A sidecar whose only mount is how a named volume bound onto the workspace is listed. */
	const sidecar = (id: string, workingDir: string) => ({
		Id: id,
		State: 'running',
		Labels: {
			'com.docker.compose.project': 'ws_devcontainer',
			'com.docker.compose.project.working_dir': workingDir
		},
		Mounts: [{ Type: 'volume', Name: 'v', Source: '/var/lib/docker/volumes/v/_data', RW: true }]
	});

	test('stops a compose sidecar by its working dir once the primary is gone', async () => {
		const stopped: string[] = [];
		g.__codebayDocker = Promise.resolve({
			listContainers: async () => [
				sidecar('composed-in-subfolder', `${ws}/.devcontainer`),
				sidecar('composed-at-root', ws),
				sidecar('other-instance', '/data/instances/xyz/ws/.devcontainer'),
				sidecar('prefix-sibling', `${ws}-other/.devcontainer`)
			],
			getContainer: (id: string) => ({ stop: async () => void stopped.push(id) })
		});
		expect(await stopWorkspaceContainers(ws, null)).toEqual([]);
		expect(stopped.sort()).toEqual(['composed-at-root', 'composed-in-subfolder']);
	});
});
