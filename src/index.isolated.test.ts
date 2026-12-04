import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi, sequence } from 'mochi-framework';
import { themeHandle } from './lib/theme.server.ts';
import { frameGuard } from './lib/handle.server.ts';
import { PROXY_PREFIX } from './lib/proxy.server.ts';

// Stands in for a proxied code-server document: text/html that themeHandle must not rewrite.
const proxyPath = `${PROXY_PREFIX}/test/page`;
const permissiveProxyPath = `${PROXY_PREFIX}/test/permissive`;
const routes = {
	'/': Mochi.page('./src/__fixtures__/HelloWorld.svelte'),
	'/ide-bar': Mochi.page('./src/__fixtures__/IdeBarStrip.svelte'),
	[proxyPath]: Mochi.api(
		() =>
			new Response('<html lang="en">proxied</html>', {
				headers: { 'Content-Type': 'text/html' }
			})
	),
	// A container answering on the proxied port picks its own headers, permissive framing included.
	[permissiveProxyPath]: Mochi.api(
		() =>
			new Response('<html lang="en">proxied</html>', {
				headers: {
					'Content-Type': 'text/html',
					'Content-Security-Policy': 'frame-ancestors *',
					'X-Frame-Options': 'ALLOWALL'
				}
			})
	)
};

// Mochi.serve() is a process-wide singleton (see mochiConfig.ts), so every
// isolated test that needs a live server shares this one instance — including
// the themeHandle and frameGuard checks below, which is why `handle` is wired in here.
describe('minimal app', () => {
	let server: Server<undefined>;
	let outDir: string;
	let base: string;

	beforeAll(async () => {
		outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-minimal-test-'));
		server = await Mochi.serve({
			port: 0,
			development: false,
			logger: { enabled: false },
			outDir,
			htmlShell: './src/shell.html',
			handle: sequence(frameGuard, themeHandle),
			routes
		});
		base = `http://localhost:${server.port}`;
	});

	afterAll(() => {
		server.stop(true);
		rmSync(outDir, { recursive: true, force: true });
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

	test('leaves proxied code-server HTML untouched even with a theme cookie', async () => {
		const res = await fetch(`${base}${proxyPath}`, { headers: { Cookie: 'theme=dark' } });
		expect(await res.text()).not.toContain('data-theme');
	});

	/** Every policy in the header is enforced, so one `frame-ancestors 'self'` among them is enough. */
	function framingRestricted(res: Response): boolean {
		const policies = (res.headers.get('content-security-policy') ?? '').split(',');
		return (
			policies.some((p) => p.trim() === "frame-ancestors 'self'") &&
			res.headers.get('x-frame-options') === 'SAMEORIGIN'
		);
	}

	test('manager pages refuse to be framed by another origin', async () => {
		expect(framingRestricted(await fetch(base))).toBe(true);
		expect(framingRestricted(await fetch(`${base}/no-such-page`))).toBe(true);
	});

	test('a proxied editor refuses to be framed by another origin', async () => {
		expect(framingRestricted(await fetch(`${base}${proxyPath}`))).toBe(true);
	});

	test("a proxied container can't loosen the framing policy with its own headers", async () => {
		const res = await fetch(`${base}${permissiveProxyPath}`);
		expect(framingRestricted(res)).toBe(true);
		expect(res.headers.get('content-security-policy')).toContain('frame-ancestors *');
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
