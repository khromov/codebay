import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readGitBranch } from './git.server.ts';

describe('readGitBranch', () => {
	let ws: string;
	let host: string;
	beforeEach(() => {
		ws = mkdtempSync(join(tmpdir(), 'codebay-branch-ws-'));
		host = mkdtempSync(join(tmpdir(), 'codebay-branch-host-'));
		mkdirSync(join(ws, '.git'));
	});
	afterEach(() => {
		rmSync(ws, { recursive: true, force: true });
		rmSync(host, { recursive: true, force: true });
	});

	test('reads the branch, or a short SHA when detached', async () => {
		writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
		expect(await readGitBranch(ws)).toBe('feature/x');
		writeFileSync(join(ws, '.git', 'HEAD'), '0123456789abcdef\n');
		expect(await readGitBranch(ws)).toBe('0123456');
	});

	test('never reads a host file through a HEAD the sandbox symlinked out', async () => {
		writeFileSync(join(host, 'secret'), 'ref: refs/heads/host-secret\n');
		symlinkSync(join(host, 'secret'), join(ws, '.git', 'HEAD'));
		expect(await readGitBranch(ws)).toBeNull();
	});

	// Windows has no FIFOs, and Git for Windows' `mkfifo` exits 0 without one, so this would pass untested.
	test.skipIf(process.platform === 'win32')(
		'answers null instead of hanging on a HEAD the sandbox replaced with a FIFO',
		async () => {
			expect(Bun.spawnSync(['mkfifo', join(ws, '.git', 'HEAD')]).exitCode).toBe(0);
			expect(await readGitBranch(ws)).toBeNull();
		}
	);
});
