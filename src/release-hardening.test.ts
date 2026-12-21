import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
type Job = {
	uses?: string;
	permissions?: Record<string, string>;
	environment?: string | { name: string };
	env?: Record<string, string>;
	steps?: Step[];
};
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };

const root = join(import.meta.dir, '..');
const workflowsDir = join(root, '.github', 'workflows');
const workflowFiles = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));

function workflow(file: string): Workflow {
	return Bun.YAML.parse(readFileSync(join(workflowsDir, file), 'utf8')) as Workflow;
}

function allSteps(): { file: string; job: string; step: Step }[] {
	return workflowFiles.flatMap((file) =>
		Object.entries(workflow(file).jobs).flatMap(([job, j]) =>
			(j.steps ?? []).map((step) => ({ file, job, step }))
		)
	);
}

describe('GitHub workflows', () => {
	test('every action is pinned to a full commit SHA', () => {
		const reusable = workflowFiles.flatMap((file) =>
			Object.entries(workflow(file).jobs).map(([job, j]) => ({ file, job, step: { uses: j.uses } }))
		);
		const unpinned = [...allSteps(), ...reusable]
			.filter(({ step }) => step.uses && !step.uses.startsWith('./'))
			.filter(({ step }) => !/@[0-9a-f]{40}$/.test(step.uses!))
			.map(({ file, job, step }) => `${file} ${job}: ${step.uses}`);
		expect(unpinned).toEqual([]);
	});

	test('no step installs a floating @latest package', () => {
		const floating = allSteps()
			.filter(({ step }) => /@latest\b/.test(step.run ?? ''))
			.map(({ file, job, step }) => `${file} ${job}: ${step.run}`);
		expect(floating).toEqual([]);
	});
});

describe('release.yml', () => {
	const release = workflow('release.yml');
	const job = (id: string): Job => release.jobs[id] ?? {};

	test('grants nothing at workflow scope', () => {
		expect(release.permissions).toEqual({});
	});

	test('only a job that runs no project code can mint the npm OIDC token', () => {
		const minting = Object.entries(release.jobs).filter(
			([, job]) => job.permissions?.['id-token'] === 'write'
		);
		expect(minting.map(([id]) => id)).toEqual(['publish']);
		const publish = job('publish');
		expect(publish.permissions).toEqual({ 'id-token': 'write' });
		for (const step of publish.steps ?? []) {
			if (step.uses) expect(step.uses).toMatch(/^actions\/(setup-node|download-artifact)@/);
			else
				expect(step.run).toMatch(
					/^npm (install -g "npm@\$NPM_VERSION"|publish \.\/dist\/\*\.tgz )/
				);
		}
	});

	test('publishing runs behind a deployment environment', () => {
		expect(job('publish').environment).toBe('npm-publish');
	});

	test('the build job validates the tag, then checks it out without persisting the token', () => {
		const steps = job('build').steps ?? [];
		const checkout = steps.findIndex((s) => s.uses?.startsWith('actions/checkout@'));
		const guard = steps.findIndex((s) => s.name === 'Refuse anything but a release tag');
		expect(guard).toBeGreaterThanOrEqual(0);
		expect(guard).toBeLessThan(checkout);
		expect(steps[checkout]?.with?.ref).toBe('refs/tags/${{ env.TAG }}');
		expect(steps[checkout]?.with?.['persist-credentials']).toBe(false);
	});

	test.skipIf(process.platform === 'win32' || !Bun.which('jq'))(
		'the build job refuses a tag that disagrees with package.json',
		() => {
			const check = job('build').steps?.find(
				(s) => s.name === "Refuse a tag that doesn't match package.json"
			);
			const dir = mkdtempSync(join(tmpdir(), 'codebay-release-'));
			try {
				writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.17.2' }));
				const passes = (tag: string) =>
					Bun.spawnSync(['bash', '-e', '-c', check!.run!], {
						cwd: dir,
						env: { ...process.env, TAG: tag }
					}).exitCode === 0;
				expect(passes('codebay-v0.17.2')).toBe(true);
				expect(passes('codebay-v0.17.3')).toBe(false);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	);

	test.skipIf(process.platform === 'win32' || !Bun.which('npm'))(
		'the build job packs into the directory it uploads from',
		() => {
			const steps = job('build').steps ?? [];
			const pack = steps.find((s) => s.run?.includes('npm pack'));
			const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
			const dir = mkdtempSync(join(tmpdir(), 'codebay-release-'));
			try {
				writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pkg', version: '1.0.0' }));
				const { exitCode } = Bun.spawnSync(['bash', '-e', '-c', pack!.run!], { cwd: dir });
				expect(exitCode).toBe(0);
				const matches = [...new Bun.Glob(String(upload?.with?.path)).scanSync(dir)];
				expect(matches).toEqual(['dist/pkg-1.0.0.tgz']);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	);

	test.skipIf(process.platform === 'win32')('only a codebay-vX.Y.Z tag gets built', () => {
		const guard = job('build').steps?.find((s) => s.name === 'Refuse anything but a release tag');
		expect(guard?.run).toBeDefined();
		const accepts = (tag: string) =>
			Bun.spawnSync(['bash', '-e', '-c', guard!.run!], { env: { ...process.env, TAG: tag } })
				.exitCode === 0;
		expect(accepts('codebay-v0.17.2')).toBe(true);
		for (const tag of [
			'',
			'main',
			'v0.17.2',
			'refs/heads/main',
			'codebay-v0.17',
			'codebay-v0.17.2-rc.1',
			'codebay-v0.17.2\nmain',
			'0123456789abcdef0123456789abcdef01234567'
		]) {
			expect(accepts(tag)).toBe(false);
		}
	});
});

describe('Docker build context', () => {
	const ignored = readFileSync(join(root, '.dockerignore'), 'utf8')
		.split('\n')
		.map((l) => l.trim());

	test('keeps .env files and local Claude settings out of the image', () => {
		expect(ignored).toEqual(expect.arrayContaining(['**/.env', '**/.env.*', '.claude']));
	});
});

describe('.env', () => {
	test.skipIf(!existsSync(join(root, '.git')))('is git-ignored and untracked', () => {
		// check-ignore reports a tracked file as not ignored, so this also proves it is untracked.
		for (const path of ['.env', '.env.production']) {
			const { exitCode } = Bun.spawnSync(['git', 'check-ignore', '-q', path], { cwd: root });
			expect(exitCode).toBe(0);
		}
	});
});
