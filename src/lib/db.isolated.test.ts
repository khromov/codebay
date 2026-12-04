import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Point the DB at a throwaway dir *before* importing db.server (config.server reads
// DATA_DIR at module-eval time, and db.server opens the connection on import).
const dataDir = mkdtempSync(join(tmpdir(), 'codebay-db-'));
process.env.DATA_DIR = dataDir;

// Type-only import is fully erased, so it doesn't evaluate db.server before DATA_DIR is set.
import type { InstanceRow } from './db.server.ts';

const db = await import('./db.server.ts');

afterAll(() => {
	// force: covers ENOENT only. Windows raises EBUSY here whenever this file's DATA_DIR won the
	// race to open the globalThis-pinned SQLite handle, which is never closed; the OS reaps the
	// temp dir either way, so a failed unlink must not fail the suite.
	try {
		rmSync(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
	} catch {
		// Best-effort: it lives under the OS temp dir.
	}
});

function makeInstance(id: string, hostPort: number): InstanceRow {
	return {
		id,
		name: id,
		source_path: '/tmp/src',
		workspace_path: '/tmp/ws',
		host_port: hostPort,
		container_id: null,
		remote_workspace_folder: null,
		status: 'creating',
		error: null,
		created_at: Date.now(),
		bridge_token: 'tok',
		remote_user: null,
		image_source: null,
		avatar: null,
		mode: 'ide',
		terminal_split: 0,
		config_migrated: 1
	};
}

describe('usedPorts union + port_forwards helpers', () => {
	beforeAll(() => {
		db.insertInstance(makeInstance('a', 8001));
		db.insertInstance(makeInstance('b', 8002));
	});

	test('usedPorts unions instance host ports with forwarded host ports', () => {
		db.insertForward({
			instance_id: 'a',
			container_port: 3000,
			host_port: 8003,
			created_at: Date.now()
		});
		db.insertForward({
			instance_id: 'a',
			container_port: 5173,
			host_port: 8004,
			created_at: Date.now()
		});
		expect(db.usedPorts().sort((x, y) => x - y)).toEqual([8001, 8002, 8003, 8004]);
	});

	test('listForwards returns only the instance rows; deleteForward drops one', () => {
		expect(db.listForwards('a').map((f) => f.container_port)).toEqual([3000, 5173]);
		db.deleteForward('a', 3000);
		expect(db.listForwards('a').map((f) => f.container_port)).toEqual([5173]);
		expect(db.usedPorts()).not.toContain(8003);
	});

	test('deleteForwards removes every forward for an instance', () => {
		db.deleteForwards('a');
		expect(db.listForwards('a')).toEqual([]);
		expect(db.usedPorts().sort((x, y) => x - y)).toEqual([8001, 8002]);
	});
});

describe('options key/value helpers', () => {
	test('getOption returns null when unset', () => {
		expect(db.getOption('default_image')).toBeNull();
	});

	test('setOption stores and overwrites a value', () => {
		db.setOption('default_image', 'my/image:1');
		expect(db.getOption('default_image')).toBe('my/image:1');
		db.setOption('default_image', 'other/image:2');
		expect(db.getOption('default_image')).toBe('other/image:2');
	});

	test('instance_filter round-trips through the option store', () => {
		expect(db.getOption('instance_filter')).toBeNull();
		db.setOption('instance_filter', 'active');
		expect(db.getOption('instance_filter')).toBe('active');
		db.setOption('instance_filter', 'stopped');
		expect(db.getOption('instance_filter')).toBe('stopped');
	});
});

describe('updateInstance image_source + insert round-trip', () => {
	test('image_source persists through insert and update', () => {
		db.insertInstance(makeInstance('img', 8101));
		expect(db.getInstance('img')?.image_source).toBeNull();
		db.updateInstance('img', { image_source: 'local' });
		expect(db.getInstance('img')?.image_source).toBe('local');
		db.updateInstance('img', { image_source: 'mcr.microsoft.com/devcontainers/universal:2' });
		expect(db.getInstance('img')?.image_source).toBe('mcr.microsoft.com/devcontainers/universal:2');
	});

	test('terminal_split defaults to closed and round-trips', () => {
		db.insertInstance(makeInstance('split', 8102));
		expect(db.getInstance('split')?.terminal_split).toBe(0);
		db.updateInstance('split', { terminal_split: 1 });
		expect(db.getInstance('split')?.terminal_split).toBe(1);
	});

	test('avatar persists through insert; null when unset', () => {
		db.insertInstance(makeInstance('no-avatar', 8103));
		expect(db.getInstance('no-avatar')?.avatar).toBeNull();
		db.insertInstance({ ...makeInstance('has-avatar', 8104), avatar: 'octopus' });
		expect(db.getInstance('has-avatar')?.avatar).toBe('octopus');
	});
});

/** Opens the DB in a child Bun, since this process's handle is pinned to whichever DATA_DIR won. */
function modesAfterOpen(dir: string): Record<string, number | null> {
	const mod = resolve(import.meta.dir, 'db.server.ts');
	const script =
		`const { existsSync, statSync } = await import('node:fs');` +
		`const db = await import(${JSON.stringify(mod)}); db.setOption('k', 'v');` +
		`const d = process.env.DATA_DIR; const files = { dir: d, db: d + '/app.sqlite', wal: d + '/app.sqlite-wal', shm: d + '/app.sqlite-shm' };` +
		`console.log(JSON.stringify(Object.fromEntries(Object.entries(files).map(([k, f]) => [k, existsSync(f) ? statSync(f).mode & 0o777 : null]))));`;
	const res = Bun.spawnSync([process.execPath, '-e', script], {
		cwd: dataDir,
		env: { ...process.env, DATA_DIR: dir }
	});
	expect(res.exitCode).toBe(0);
	return JSON.parse(res.stdout.toString().trim().split('\n').pop()!);
}

// Windows has no POSIX mode bits for these to assert on.
describe.skipIf(process.platform === 'win32')('data dir permissions', () => {
	test('a fresh DATA_DIR and its database are owner-only', () => {
		const modes = modesAfterOpen(join(dataDir, 'fresh', 'state'));
		expect(modes).toEqual({ dir: 0o700, db: 0o600, wal: 0o600, shm: 0o600 });
	});

	test('a data dir and database an older version left world-readable are narrowed on open', () => {
		const dir = join(dataDir, 'legacy');
		mkdirSync(dir, { mode: 0o755 });
		writeFileSync(join(dir, 'app.sqlite'), '');
		chmodSync(join(dir, 'app.sqlite'), 0o644);
		expect(modesAfterOpen(dir)).toEqual({ dir: 0o700, db: 0o600, wal: 0o600, shm: 0o600 });
	});
});
