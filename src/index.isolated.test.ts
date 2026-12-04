import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi, sequence } from 'mochi-framework';
import * as config from './lib/config.server.ts';
import { basicAuth } from './lib/auth.server.ts';
import { themeHandle } from './lib/theme.server.ts';

// Pinned like auth.isolated.test.ts does, so a developer's exported password can't skew the gate.
const realConfig = { ...config };
function setPassword(password: string): void {
	mock.module('./lib/config.server.ts', () => ({ ...realConfig, BASIC_AUTH_PASSWORD: password }));
}

const routes = {
	'/': Mochi.page('./src/__fixtures__/HelloWorld.svelte'),
	'/ide-bar': Mochi.page('./src/__fixtures__/IdeBarStrip.svelte')
};

// Mochi.serve() is a process-wide singleton (see mochiConfig.ts), so every
// isolated test that needs a live server shares this one instance — including
// the themeHandle checks below, which is why `handle` mirrors src/index.ts.
describe('minimal app', () => {
	let server: Server<undefined>;
	let outDir: string;
	let base: string;

	beforeAll(async () => {
		setPassword('');
		outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-minimal-test-'));
		server = await Mochi.serve({
			port: 0,
			development: false,
			logger: { enabled: false },
			outDir,
			htmlShell: './src/shell.html',
			handle: sequence(basicAuth, themeHandle),
			routes
		});
		base = `http://localhost:${server.port}`;
	});

	afterAll(() => {
		server.stop(true);
		rmSync(outDir, { recursive: true, force: true });
		setPassword(realConfig.BASIC_AUTH_PASSWORD);
	});

	test('GET / renders Hello world', async () => {
		const res = await fetch(base);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('Hello Mochi!');
	});

	test('GET / renders auto theme (no data-theme attribute) with no theme cookie', async () => {
		const res = await fetch(base);
		expect(await res.text()).not.toContain('<html data-theme');
	});

	test('GET / renders data-theme="light" when the theme cookie is light', async () => {
		const res = await fetch(base, { headers: { Cookie: 'theme=light' } });
		expect(await res.text()).toContain('<html data-theme="light"');
	});

	test('GET / renders data-theme="dark" when the theme cookie is dark', async () => {
		const res = await fetch(base, { headers: { Cookie: 'theme=dark' } });
		expect(await res.text()).toContain('<html data-theme="dark"');
	});

	// A tablist may only own tabs, so the stop buttons beside them need a plain nav instead.
	test('IDE tab strip renders a nav of buttons, every stop button in the Tab order', async () => {
		const html = await (await fetch(`${base}/ide-bar`)).text();
		expect(html).toContain('<nav class="tabs');
		expect(html).not.toMatch(/role="tab(list)?"/);
		expect(html).not.toContain('tabindex="-1"');
		expect(html).toMatch(/aria-current="page"[^>]*title="beta"/);
		expect(html.match(/aria-label="Stop (alpha|beta)"/g)).toHaveLength(2);
	});
});
