import { checkPresence, execInContainer } from '../lib/exec.server.ts';
import type { Injection } from '../lib/injections.server.ts';

// A bare exit status proves nothing: the shell runs an empty file as a script and exits 0.
const TTYD_WORKS = 'case "$(ttyd --version 2>&1)" in *"ttyd version"*) true;; *) false;; esac';

/**
 * Package managers first (ttyd is in recent Debian/Ubuntu/Alpine repos), then the upstream
 * static binary for arches/distros without a package. The default image is Debian, so apt-get
 * is the real path.
 */
export const INSTALL_SCRIPT =
	`if ${TTYD_WORKS}; then exit 0; fi; ` +
	'export DEBIAN_FRONTEND=noninteractive; ' +
	`if command -v apt-get >/dev/null 2>&1; then apt-get update -y >/dev/null 2>&1 && apt-get install -y --no-install-recommends ttyd >/dev/null 2>&1 && ${TTYD_WORKS} && exit 0; fi; ` +
	`if command -v apk >/dev/null 2>&1; then apk add --no-cache ttyd >/dev/null 2>&1 && ${TTYD_WORKS} && exit 0; fi; ` +
	'case "$(uname -m)" in x86_64|amd64) t=x86_64;; aarch64|arm64) t=aarch64;; armv7l|armv6l) t=arm;; i686|i386) t=i686;; *) echo "unsupported arch: $(uname -m)" >&2; exit 1;; esac; ' +
	'command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is needed to verify the ttyd download" >&2; exit 1; }; ' +
	'r=https://github.com/tsl0922/ttyd/releases; ' +
	// The tag comes from one `releases/latest` redirect (not the rate-limited API), so the binary and its sums can't straddle a release.
	'if command -v curl >/dev/null 2>&1; then get() { curl -fsSL "$1" -o "$2"; }; loc="$(curl -fsS -o /dev/null -w "%{redirect_url}" "$r/latest")"; ' +
	'elif command -v wget >/dev/null 2>&1; then get() { wget -qO "$2" "$1"; }; loc="$(wget -S --spider "$r/latest" 2>&1)"; ' +
	'else echo "no curl/wget to fetch ttyd" >&2; exit 1; fi; ' +
	'tag=""; case "$loc" in */releases/tag/*) tag="${loc#*/releases/tag/}"; tag="${tag%%[!A-Za-z0-9._-]*}";; esac; ' +
	'[ -n "$tag" ] || { echo "could not resolve the latest ttyd release" >&2; exit 1; }; ' +
	// Beside the target, so the final `mv` is an atomic rename and a project's TMPDIR can't redirect it.
	'f="$(mktemp /usr/local/bin/.ttyd.XXXXXX)" || exit 1; ' +
	'm="$(mktemp /usr/local/bin/.ttyd-sums.XXXXXX)" || { rm -f "$f"; exit 1; }; ' +
	'fail() { echo "$1" >&2; rm -f "$f" "$m"; exit 1; }; ' +
	'get "$r/download/$tag/SHA256SUMS" "$m" || fail "could not fetch SHA256SUMS for ttyd $tag"; ' +
	's=""; while read -r h n || [ -n "$h" ]; do [ "$n" = "ttyd.$t" ] && s="$h"; done < "$m"; ' +
	'case "$s" in ""|*[!0-9a-f]*) fail "SHA256SUMS for ttyd $tag has no entry for ttyd.$t";; esac; ' +
	'get "$r/download/$tag/ttyd.$t" "$f"; ' +
	'[ "$(sha256sum "$f" | cut -d" " -f1)" = "$s" ] || fail "ttyd $tag download failed or did not match its SHA256SUMS entry"; ' +
	`chmod 0755 "$f" && mv -f "$f" /usr/local/bin/ttyd; rm -f "$f" "$m"; ${TTYD_WORKS}`;

export const CHECK_SCRIPT = `${TTYD_WORKS} && echo 1 || echo 0`;

/**
 * The runtime fallback to the build-time `codebay-ttyd` feature (the primary install), mirroring
 * tmux. Terminal-mode only — `resolveInjections(mode)` keeps it out of IDE instances entirely.
 */
export const ttyd: Injection = {
	id: 'ttyd',
	label: 'ttyd',
	modes: ['terminal'],

	async apply(target, log) {
		log('Installing ttyd…\n');
		// Omitting remoteUser runs as root, which the package install / /usr/local/bin write needs.
		const install = await execInContainer(
			{ containerId: target.containerId },
			{ script: INSTALL_SCRIPT }
		);
		log(
			install.ok
				? '✓ ttyd installed\n'
				: `⚠ ttyd install failed: ${install.error} — the terminal won't be reachable\n`
		);
	},

	async check(target) {
		return checkPresence(target, CHECK_SCRIPT);
	}
};
