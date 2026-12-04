import { describe, expect, test } from 'bun:test';
import { idFromHost, parseOriginTemplate, templateOrigin } from './origin-template.ts';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

describe('INSTANCE_ORIGIN template', () => {
	test('parses a wildcard https origin', () => {
		const t = parseOriginTemplate('https://{id}.codebay.example.com');
		expect(t).toEqual({ protocol: 'https:', suffix: 'codebay.example.com' });
		expect(templateOrigin(t, ID)).toBe(`https://${ID}.codebay.example.com`);
	});

	test('keeps a non-default port and drops a default one', () => {
		expect(parseOriginTemplate('http://{id}.codebay.lan:7000').suffix).toBe('codebay.lan:7000');
		expect(parseOriginTemplate('https://{id}.codebay.lan:443').suffix).toBe('codebay.lan');
	});

	test('rejects templates that could not name one host per instance', () => {
		for (const bad of [
			'https://codebay.example.com',
			'https://{id}.{id}.example.com',
			'https://codebay.example.com/{id}',
			'https://x{id}.example.com',
			'https://{id}.example.com/path',
			'ftp://{id}.example.com',
			'https://user@{id}.example.com'
		]) {
			expect(() => parseOriginTemplate(bad)).toThrow();
		}
	});

	test('resolves only a UUID label under the exact suffix', () => {
		const t = parseOriginTemplate('https://{id}.codebay.example.com');
		expect(idFromHost(t, `${ID}.codebay.example.com`)).toBe(ID);
		expect(idFromHost(t, `${ID.toUpperCase()}.CODEBAY.example.com`)).toBe(ID);
		expect(idFromHost(t, 'codebay.example.com')).toBeNull();
		expect(idFromHost(t, `${ID}.codebay.example.com.evil.test`)).toBeNull();
		expect(idFromHost(t, `${ID}.evilcodebay.example.com`)).toBeNull();
		expect(idFromHost(t, `x.${ID}.codebay.example.com`)).toBeNull();
		expect(idFromHost(t, `${ID}.codebay.example.com:8443`)).toBeNull();
	});
});
