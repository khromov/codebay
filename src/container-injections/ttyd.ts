import { checkPresence, execInContainer } from '../lib/exec.server.ts';
import type { Injection } from '../lib/injections.server.ts';

/** Bump together with every sum below, taken from that release's upstream `SHA256SUMS`. */
export const TTYD_VERSION = '1.7.7';

export const TTYD_SHA256 = {
	x86_64: '8a217c968aba172e0dbf3f34447218dc015bc4d5e59bf51db2f2cd12b7be4f55',
	aarch64: 'b38acadd89d1d396a0f5649aa52c539edbad07f4bc7348b27b4f4b7219dd4165',
	arm: '05eac1223914f18c65898d72c8d14e76bbb5435f7762c6dc7f16f041994a8109',
	i686: '93e112e19c9c0dcc717e98bdba0f43fc50f0c74ae1ba5b572772c507654ed19c'
} as const;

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
	`case "$(uname -m)" in x86_64|amd64) t=x86_64 s=${TTYD_SHA256.x86_64};; aarch64|arm64) t=aarch64 s=${TTYD_SHA256.aarch64};; armv7l|armv6l) t=arm s=${TTYD_SHA256.arm};; i686|i386) t=i686 s=${TTYD_SHA256.i686};; *) echo "unsupported arch: $(uname -m)" >&2; exit 1;; esac; ` +
	`url="https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.$t"; ` +
	// Beside the target, so the final `mv` is an atomic rename and a project's TMPDIR can't redirect it.
	'f="$(mktemp /usr/local/bin/.ttyd.XXXXXX)" || exit 1; ' +
	'if command -v curl >/dev/null 2>&1; then curl -fsSL "$url" -o "$f"; ' +
	'elif command -v wget >/dev/null 2>&1; then wget -qO "$f" "$url"; ' +
	'else echo "no curl/wget to fetch ttyd" >&2; rm -f "$f"; exit 1; fi; ' +
	// Fails closed without sha256sum too, so only verified bytes ever reach PATH.
	'if [ "$(sha256sum "$f" | cut -d" " -f1)" != "$s" ]; then echo "ttyd download failed or did not match its pinned checksum" >&2; rm -f "$f"; exit 1; fi; ' +
	`chmod 0755 "$f" && mv -f "$f" /usr/local/bin/ttyd; rm -f "$f"; ${TTYD_WORKS}`;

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
