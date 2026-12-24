import { randomUUID } from 'node:crypto';
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	type Stats
} from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

// The workspace is bind-mounted read-write into the sandbox, so any path in it may be a symlink the
// container planted to reach the host. The checks precede the I/O rather than being atomic with it,
// so the writes rely on `provision` having stopped every container that can write there first.

export class UnsafeWorkspacePathError extends Error {}

/** Far above any config, task list or exclude file; a sparse multi-GB one would otherwise be buffered whole. */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/** Suffix of the temp files `writeConfined` renames into place; git-excluded in case one strands. */
export const CONFINED_TMP_SUFFIX = '.codebay-tmp';

// O_NONBLOCK so a FIFO can't park the read forever; O_NOFOLLOW so a last component swapped for a
// link after the realpath check fails instead of being followed. Both are 0 on Windows.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function escapes(rel: string): boolean {
	return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function resolveInside(workspaceDir: string, path: string): string {
	let real: string;
	try {
		real = realpathSync(path);
	} catch (err) {
		// A dangling or looping link can't be shown to stay inside, where a missing path is just missing.
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new UnsafeWorkspacePathError(
				`${relative(workspaceDir, path)} is a symlink that leads nowhere, so Codebay won't follow it`
			);
		}
		throw err;
	}
	if (escapes(relative(realpathSync(workspaceDir), real))) {
		throw new UnsafeWorkspacePathError(
			`${relative(workspaceDir, path)} resolves outside the workspace (to ${real}), so Codebay won't follow it`
		);
	}
	return real;
}

function assertReadable(workspaceDir: string, path: string, st: Stats): void {
	if (!st.isFile()) {
		throw new UnsafeWorkspacePathError(`${relative(workspaceDir, path)} is not a regular file`);
	}
	if (st.size > MAX_READ_BYTES) {
		throw new UnsafeWorkspacePathError(`${relative(workspaceDir, path)} is too large to read`);
	}
}

export function readConfinedSync(workspaceDir: string, path: string): string {
	const fd = openSync(resolveInside(workspaceDir, path), READ_FLAGS);
	try {
		assertReadable(workspaceDir, path, fstatSync(fd));
		return readFileSync(fd, 'utf8');
	} finally {
		closeSync(fd);
	}
}

export async function readConfined(workspaceDir: string, path: string): Promise<string> {
	const file = await open(resolveInside(workspaceDir, path), READ_FLAGS);
	try {
		assertReadable(workspaceDir, path, await file.stat());
		return await file.readFile('utf8');
	} finally {
		await file.close();
	}
}

/** Vets each level before creating the next, where `mkdir -p` would create through a link. */
function ensureConfinedDir(workspaceDir: string, dir: string): void {
	const rel = relative(workspaceDir, dir);
	if (escapes(rel)) throw new UnsafeWorkspacePathError(`${dir} is not inside the workspace`);
	let current = workspaceDir;
	for (const part of rel.split(sep).filter(Boolean)) {
		current = join(current, part);
		if (!lstatSync(current, { throwIfNoEntry: false })) mkdirSync(current);
		resolveInside(workspaceDir, current);
	}
}

/** Windows refuses to replace a file the indexer or antivirus briefly holds open. */
async function renameWithRetry(from: string, to: string): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await rename(from, to);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
			if (process.platform !== 'win32' || !transient || attempt >= 5) throw err;
			await Bun.sleep(50 * (attempt + 1));
		}
	}
}

/** Renaming a fresh temp file over `path` replaces a symlink planted there instead of writing through it. */
export async function writeConfined(
	workspaceDir: string,
	path: string,
	content: string,
	mode?: number
): Promise<void> {
	const dir = dirname(path);
	ensureConfinedDir(workspaceDir, dir);
	const tmp = join(dir, `.${basename(path)}.${randomUUID()}${CONFINED_TMP_SUFFIX}`);
	// `wx` is O_CREAT|O_EXCL, which refuses to follow a symlink at the temp name too.
	const file = await open(tmp, 'wx');
	try {
		try {
			await file.writeFile(content, 'utf8');
			if (mode !== undefined) await file.chmod(mode);
		} finally {
			await file.close();
		}
		await renameWithRetry(tmp, path);
	} catch (err) {
		await unlink(tmp).catch(() => {});
		throw err;
	}
}

/** `unlink` never follows the last component, so only the directories above it need vetting. */
export async function unlinkConfined(workspaceDir: string, path: string): Promise<void> {
	resolveInside(workspaceDir, dirname(path));
	await unlink(path);
}

/** For a file someone else writes blindly, like the devcontainer CLI's lockfile. */
export async function removeUnlessRegular(workspaceDir: string, path: string): Promise<void> {
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st || st.isFile() || st.isDirectory()) return;
	if (st.isSymbolicLink()) {
		try {
			if (statSync(resolveInside(workspaceDir, path)).isFile()) return;
		} catch {
			// Dangling or escaping: the blind write would create or overwrite its target.
		}
	}
	await unlinkConfined(workspaceDir, path);
}
