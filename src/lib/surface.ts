import { apiPost } from '../api.ts';

/**
 * The editor lives on its own origin, which only a fresh single-use ticket opens — so a URL is
 * minted per mount or connection rather than derived from the instance.
 */
export async function surfaceUrl(
	id: string,
	kind: 'frame' | 'socket',
	arg?: string
): Promise<string> {
	const { url } = await apiPost<{ url: string }>(
		`/api/instances/${id}/surface`,
		arg ? { kind, arg } : { kind },
		'Could not open the instance'
	);
	return url;
}

/**
 * Opened before the await so the popup keeps the click's user activation, and detached from its
 * opener first so the editor's origin can't navigate this tab.
 */
export function openEditorWindow(id: string, onError: (err: Error) => void): void {
	const win = window.open('about:blank', '_blank');
	if (!win) return;
	win.opener = null;
	surfaceUrl(id, 'frame').then(
		(url) => win.location.replace(url),
		(err: Error) => {
			win.close();
			onError(err);
		}
	);
}
