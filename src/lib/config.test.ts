import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binShim, devcontainerBin, parseFrameAncestors } from './config.server.ts';
import { spawnCapture } from './spawn.server.ts';

const WINDOWS = process.platform === 'win32';

describe('binShim', () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'codebay-shim-'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test('picks the name the running platform can actually spawn', () => {
		// A real Windows .bin holds all three: npm's extensionless POSIX sh script (unspawnable
		// there), Bun's .bunx data file, and the .exe that actually runs.
		writeFileSync(join(dir, 'devcontainer'), '#!/usr/bin/env node\n');
		writeFileSync(join(dir, 'devcontainer.bunx'), 'not an executable');
		writeFileSync(join(dir, 'devcontainer.exe'), 'binary');

		expect(binShim(dir, 'devcontainer')).toBe(
			join(dir, WINDOWS ? 'devcontainer.exe' : 'devcontainer')
		);
	});

	test('never selects the .bunx sibling, which throws EFTYPE when spawned', () => {
		writeFileSync(join(dir, 'devcontainer.bunx'), 'not an executable');
		expect(binShim(dir, 'devcontainer')).toBeNull();
	});

	test('returns null rather than a path that does not exist, so callers can fall back', () => {
		expect(binShim(dir, 'devcontainer')).toBeNull();
	});
});

describe('devcontainerBin', () => {
	// The regression guard for the whole preflight banner: this used to resolve to a bare
	// `devcontainer.js`, which Windows cannot exec, and the failure was swallowed as "not installed".
	test('resolves to an argv that actually runs the CLI', async () => {
		const version = await spawnCapture([...devcontainerBin(), '--version']);
		expect(version).toMatch(/^\d+\.\d+\.\d+/);
	});
});

describe('parseFrameAncestors', () => {
	test('unset or blank adds nothing', () => {
		expect(parseFrameAncestors(undefined)).toEqual({ sources: [], rejected: [] });
		expect(parseFrameAncestors('  ,  ')).toEqual({ sources: [], rejected: [] });
	});

	test('accepts exact origins and non-web scheme sources, comma- or space-separated', () => {
		expect(
			parseFrameAncestors(
				'https://dash.example.com, http://192.168.1.50:8123/ vscode-webview:,vscode-file://vscode-app'
			)
		).toEqual({
			sources: [
				'https://dash.example.com',
				'http://192.168.1.50:8123',
				'vscode-webview:',
				'vscode-file://vscode-app'
			],
			rejected: []
		});
	});

	test('refuses wildcards and web-wide schemes rather than allowing every site', () => {
		const tokens = [
			'*',
			'https://*.example.com',
			'https://dash.example.com:*',
			'https:',
			'HTTP:',
			'ws:',
			'wss:'
		];
		expect(parseFrameAncestors(tokens.join(' '))).toEqual({ sources: [], rejected: tokens });
	});

	test("a typo can't smuggle another directive, keyword, path or bare host into the policy", () => {
		const tokens = [
			'https://ok.example;script-src',
			"'unsafe-inline'",
			"'none'",
			'https://dash.example.com/path',
			'dash.example.com',
			'https://user@dash.example.com',
			'https://dash.example.com:0',
			'https://dash.example.com:99999'
		];
		expect(parseFrameAncestors(['https://ok.example', ...tokens].join(' '))).toEqual({
			sources: ['https://ok.example'],
			rejected: tokens
		});
	});

	// CSP's host grammar has no brackets, so an IPv6 origin can't be listed at all.
	test('refuses IPv6 literals', () => {
		expect(parseFrameAncestors('https://[::1]:8080')).toEqual({
			sources: [],
			rejected: ['https://[::1]:8080']
		});
	});
});
