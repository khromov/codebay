/** Instance ids are UUIDs, which are already valid DNS labels. */
const ID_LABEL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const PLACEHOLDER = '{id}';
const PROBE = 'codebay-template-probe';

export interface OriginTemplate {
	/** `https:` or `http:`. */
	protocol: string;
	/** Everything after `{id}.` in the template's host, port included when it isn't the default. */
	suffix: string;
}

/** Throws with an operator-facing message, since this only runs on a value they typed. */
export function parseOriginTemplate(raw: string): OriginTemplate {
	if (raw.split(PLACEHOLDER).length !== 2) {
		throw new Error(
			`INSTANCE_ORIGIN must contain ${PLACEHOLDER} exactly once, e.g. https://{id}.codebay.example.com`
		);
	}
	let url: URL;
	try {
		url = new URL(raw.replace(PLACEHOLDER, PROBE));
	} catch {
		throw new Error(`INSTANCE_ORIGIN is not a valid URL: ${raw}`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error('INSTANCE_ORIGIN must be an http:// or https:// origin');
	}
	if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
		throw new Error('INSTANCE_ORIGIN must be a bare origin, with no path, query or credentials');
	}
	if (!url.host.startsWith(`${PROBE}.`)) {
		throw new Error(`INSTANCE_ORIGIN must put ${PLACEHOLDER} as the leftmost label of its host`);
	}
	return { protocol: url.protocol, suffix: url.host.slice(PROBE.length + 1) };
}

export function templateOrigin(t: OriginTemplate, id: string): string {
	return `${t.protocol}//${id}.${t.suffix}`;
}

/** The id a `Host` header names under the template, or null for anything else. */
export function idFromHost(t: OriginTemplate, host: string): string | null {
	const lower = host.toLowerCase();
	const tail = `.${t.suffix}`;
	if (!lower.endsWith(tail)) return null;
	const label = lower.slice(0, -tail.length);
	return ID_LABEL.test(label) ? label : null;
}
