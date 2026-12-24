import { cp, mkdir, readFile } from 'node:fs/promises';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { INSTALL_SCRIPT as TMUX_INSTALL_SCRIPT } from '../container-injections/tmux.ts';
import { INSTALL_SCRIPT as TTYD_INSTALL_SCRIPT } from '../container-injections/ttyd.ts';
import { INSTALL_SCRIPT as CLAUDE_INSTALL_SCRIPT } from '../container-injections/claude-code-install.ts';
import { EXTENSION_ID as CLAUDE_CODE_EXTENSION_ID } from '../container-injections/claude-code-ide-extension.ts';
import { ENV_FILE_NAME as CUSTOM_ENV_FILE } from '../container-injections/claude-code-custom.ts';
import { ENV_FILE_NAME as MODELS_ENV_FILE } from '../container-injections/claude-code-models.ts';
import { ENV_FILE_NAME as HOST_ENV_FILE } from '../container-injections/host-env-vars.ts';
import {
	EFFORT_ENV_VAR,
	ENV_FILE_NAME as EFFORT_ENV_FILE
} from '../container-injections/claude-effort-level.ts';
import {
	CODE_SERVER_PORT,
	DEFAULT_IMAGE,
	PUBLISH_HOST,
	TTYD_PORT,
	devcontainerBin,
	devcontainerCwd,
	dockerEnv
} from './config.server.ts';
import { spawnCapture } from './spawn.server.ts';
import { isTrackedFile, restoreTrackedFile } from './git.server.ts';
import {
	CONFINED_TMP_SUFFIX,
	readConfined,
	readConfinedSync,
	removeUnlessRegular,
	unlinkConfined,
	UnsafeWorkspacePathError,
	writeConfined
} from './workspace-fs.server.ts';
import { getOption, type InstanceMode } from './db.server.ts';
import {
	ALLOW_INITIALIZE_COMMAND_LABEL,
	claudePermissionFlags,
	type ClaudePermissionMode,
	type PortForward
} from '../types.ts';

/**
 * Coder's code-server feature in any registry, tag, digest or casing (the CLI lowercases ids), plus a
 * vendored `./code-server` copy and the release tarball: its entrypoint runs code-server in the
 * foreground and never returns, stalling every feature entrypoint after it.
 */
const UPSTREAM_CODE_SERVER_FEATURE =
	/(?:^|\/)code-server(?:[:@]|$)|\/devcontainer-feature-code-server\.tgz$/i;

/**
 * Installs the Claude Code CLI into the default image. Needs Node — supplied by NODE_FEATURE.
 * Default-image only: NODE_FEATURE installs via nvm, which refuses to run when the image sets
 * NPM_CONFIG_PREFIX, so a project-supplied image gets the sniffing CLAUDE_FEATURE_DIR instead.
 */
const CLAUDE_CODE_FEATURE = 'ghcr.io/anthropics/devcontainer-features/claude-code:1.0';

/** Node.js — required by the Claude Code feature, which no longer bundles it. */
const NODE_FEATURE = 'ghcr.io/devcontainers/features/node:1';

/** GitHub CLI (`gh`) — the default image doesn't ship it. Paired with the github-credentials injection. */
const GITHUB_CLI_FEATURE = 'ghcr.io/devcontainers/features/github-cli:1';

const CODE_SERVER_SETTINGS_FILE = 'code-server-settings.json';

/** Relative to .devcontainer/. */
const TMUX_FEATURE_DIR = 'codebay-tmux';

const TMUX_FEATURE_METADATA = {
	id: 'codebay-tmux',
	version: '1.0.0',
	name: 'tmux (Codebay, best-effort)',
	description:
		'Installs tmux at image build time so the Terminal task can run in a persistent session. Never fails the build.'
};

/**
 * Build time is the only reliable moment to fetch packages in a container that
 * firewalls egress after start; failures are swallowed so this can't break a build.
 */
const TMUX_FEATURE_INSTALL =
	'#!/bin/sh\n' +
	'(\n' +
	`${TMUX_INSTALL_SCRIPT}\n` +
	') || echo "codebay-tmux: install failed (non-fatal); the manager retries after the container starts"\n' +
	'exit 0\n';

/** Relative to .devcontainer/. Only written for IDE-mode instances. */
const CODE_SERVER_FEATURE_DIR = 'codebay-code-server';

const CODE_SERVER_FEATURE_METADATA = {
	id: 'codebay-code-server',
	version: '1.0.0',
	name: 'code-server (Codebay)',
	description:
		'Installs code-server at image build time and registers no entrypoint; Codebay launches it from postStartCommand.',
	// Named apart from the installer's own `VERSION`, so an image's env can never stand in for them.
	options: {
		codeServerVersion: { type: 'string', default: '' },
		codeServerExtensions: { type: 'string', default: '' }
	},
	// Carried over from the upstream feature, so every image still has the curl its install needs.
	dependsOn: { 'ghcr.io/devcontainers/features/common-utils:2': {} }
};

/**
 * Fatal, unlike tmux/ttyd: nothing installs code-server after the build, and an IDE instance without
 * it is dead — unless the image already ships one, which a firewalled build then keeps.
 */
const CODE_SERVER_FEATURE_INSTALL =
	'#!/bin/sh\n' +
	'version="${CODESERVERVERSION-}"; extensions="${CODESERVEREXTENSIONS-}"\n' +
	// The installer takes these from the environment, so an image's own `ENV VERSION=…` would pick
	// the release (the upstream feature masked it with an empty `version` option).
	'unset VERSION OS ARCH DISTRO EDGE DRY_RUN TRACE RSH RSH_ARGS OPTIONAL METHOD YARN_PATH BREW_PATH\n' +
	'had=$(command -v code-server || true)\n' +
	'installer=$(mktemp)\n' +
	// Fetched to a file because `curl | sh` reports sh's status, not curl's. Only the standalone-archive
	// fallback reads --prefix, which otherwise lands in root's ~/.local.
	'if curl -fsSL https://code-server.dev/install.sh -o "$installer" && ' +
	'sh "$installer" --prefix=/usr/local ${version:+"--version=$version"}; then :\n' +
	'elif [ -n "$had" ]; then echo "codebay-code-server: install failed; keeping the image\'s own $had" >&2\n' +
	'else rm -f "$installer"; exit 1\n' +
	'fi\n' +
	'rm -f "$installer"\n' +
	'rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/code-server"\n' +
	'command -v code-server >/dev/null 2>&1 || { echo "codebay-code-server: code-server is not on PATH after the install" >&2; exit 1; }\n' +
	// Same as the upstream feature's `extensions` option: comma-separated, installed for the remote user.
	'IFS=,; for ext in $extensions; do\n' +
	'  [ -n "$ext" ] || continue\n' +
	'  su "${_REMOTE_USER:-root}" -c "code-server --install-extension \'$ext\'" || { echo "codebay-code-server: could not install extension $ext" >&2; exit 1; }\n' +
	'done\n';

/** Relative to .devcontainer/. Only written for terminal-mode instances. */
const TTYD_FEATURE_DIR = 'codebay-ttyd';

const TTYD_FEATURE_METADATA = {
	id: 'codebay-ttyd',
	version: '1.0.0',
	name: 'ttyd (Codebay, best-effort)',
	description:
		'Installs ttyd at image build time so the terminal is reachable in a firewalled container. Never fails the build.'
};

/** Best-effort like tmux: build time is the only reliable moment to fetch in an egress-firewalled container. */
const TTYD_FEATURE_INSTALL =
	'#!/bin/sh\n' +
	'(\n' +
	`${TTYD_INSTALL_SCRIPT}\n` +
	') || echo "codebay-ttyd: install failed (non-fatal); the manager retries after the container starts"\n' +
	'exit 0\n';

/** Relative to .devcontainer/. Only written for terminal-mode instances on a project-supplied config. */
const CLAUDE_FEATURE_DIR = 'codebay-claude';

const CLAUDE_FEATURE_METADATA = {
	id: 'codebay-claude',
	version: '1.0.0',
	name: 'Claude Code (Codebay, best-effort)',
	description:
		"Installs Claude Code at image build time when the project's own image doesn't already ship it. Never fails the build."
};

/** Best-effort like tmux/ttyd: build time is the only reliable moment to fetch in an egress-firewalled container. */
const CLAUDE_FEATURE_INSTALL =
	'#!/bin/sh\n' +
	'(\n' +
	`${CLAUDE_INSTALL_SCRIPT}\n` +
	') || echo "codebay-claude: install failed (non-fatal); the manager retries after the container starts"\n' +
	'exit 0\n';

/** Manager-dropped files the project's own .gitignore won't cover, kept out of git status. */
const MANAGER_GIT_EXCLUDES = [
	'/.devcontainer/codebay.devcontainer.json',
	'/.codebay.devcontainer.json',
	'/.devcontainer/code-server-settings.json',
	'/.devcontainer/devcontainer-lock.json',
	'/.devcontainer-lock.json',
	// The subfolder config form places the merged config, lock, and staged features one level deeper.
	'/.devcontainer/*/codebay.devcontainer.json',
	'/.devcontainer/*/devcontainer-lock.json',
	'/.devcontainer/*/codebay-tmux/',
	'/.devcontainer/*/codebay-ttyd/',
	'/.devcontainer/*/codebay-claude/',
	'/.devcontainer/*/codebay-code-server/',
	'*.codebay-backup',
	`*${CONFINED_TMP_SUFFIX}`,
	'/.devcontainer/codebay-tmux/',
	'/.devcontainer/codebay-ttyd/',
	'/.devcontainer/codebay-claude/',
	'/.devcontainer/codebay-code-server/',
	'/.devcontainer/codebay-terminal.sh',
	'/.vscode/tasks.json',
	// Self-excluding on top of this (see uploads.server.ts), so an already-running instance whose
	// info/exclude predates the upload feature still hides the folder until its next rebuild.
	'/codebay-inbox/'
];

/** Bound the manager-owned block so a rebuild can replace it without touching the user's own lines. */
const EXCLUDE_MARKER_START = '# >>> codebay (auto-generated) >>>';
const EXCLUDE_MARKER_END = '# <<< codebay <<<';

export const CODE_SERVER_SETTINGS = {
	// Overwritten at boot by the code-server-dark injection with the id this build actually
	// ships; the legacy label only has to carry a code-server old enough to still use it.
	'workbench.colorTheme': 'Default Dark Modern',
	// Counter-intuitive, and the opposite of what this file used to say: VS Code Web's
	// pre-extension paint is `getPreferredColorScheme() ?? (isWeb ? LIGHT : DARK)`, and
	// getPreferredColorScheme returns undefined unless detection is on — so turning detection
	// OFF is what forced that first paint to light. On is only safe because both preferred
	// themes below are the same dark theme, making either branch dark.
	'window.autoDetectColorScheme': true,
	// Left off so the high-contrast branch (which could resolve hcLight) stays unreachable.
	'window.autoDetectHighContrast': false,
	'workbench.preferredDarkColorTheme': 'Default Dark Modern',
	'workbench.preferredLightColorTheme': 'Default Dark Modern',
	'workbench.secondarySideBar.defaultVisibility': 'hidden',
	'chat.commandCenter.enabled': false,
	// Instances are throwaway sandboxes — never nag to install recommended extensions.
	'extensions.ignoreRecommendations': true,
	'task.allowAutomaticTasks': 'on',
	// Automatic tasks are gated behind Workspace Trust, which the bare default image lacks.
	'security.workspace.trust.enabled': false,
	'security.workspace.trust.startupPrompt': 'never',
	'security.workspace.trust.banner': 'never',
	// The browser intercepts Ctrl+Shift+V for devtools, so this is the usable clipboard path.
	'terminal.integrated.copyOnSelection': true,
	'terminal.integrated.rightClickBehavior': 'paste'
};

const TMUX_SESSION = 'codebay';

/** The split view's right-hand pane: a plain shell, kept apart from the Claude session. */
const TMUX_SHELL_SESSION = 'codebay-shell';

/** Written to `$HOME` when the post-up injection sequence finishes; the terminal launcher waits on it. */
export const INJECTIONS_DONE_FILE = '.codebay-injections-done';

/**
 * Present in `$HOME` for exactly as long as an MCP-driven `claude -p` run is executing. The
 * surface launchers read it so opening the IDE mid-run doesn't start a second Claude beside the
 * agent's — the two would share `~/.claude.json` and one project session dir, which is the same
 * read-modify-write race documented on `terminalTask` below.
 */
export const AGENT_RUN_MARKER = '.codebay-agent-active';

/**
 * IDE mode's folderOpen task touches this to stay run-once across workspace reloads, but it
 * outlives a container restart — so a relaunch must clear it or the terminal never reopens.
 */
export const TERMINAL_LAUNCHED_MARKER = '.codebay-terminal-launched';

/**
 * Far above the ~107s a real injection phase measures: at 60s this expired mid-phase and released
 * the launcher into the window where `claude-code-update`'s `npm install -g` had unlinked the
 * binary. `provision()` writes the sentinel on its failure path too, so a dead boot never waits here.
 */
const INJECTIONS_WAIT_SECONDS = 600;

/** Long enough to ride out an in-flight `npm install -g` of Claude Code. */
export const CLAUDE_BINARY_WAIT_SECONDS = 60;

/**
 * An auto-launched `claude` that starts mid-injection reads `~/.claude.json` before the trust
 * keys land and clobbers them on its next rewrite, so hold it until the sentinel appears.
 * Bounded so a failed boot (sentinel never written) still yields a usable terminal.
 */
export const WAIT_FOR_INJECTIONS =
	`[ -e "$HOME/${INJECTIONS_DONE_FILE}" ] || echo "Waiting for codebay setup to finish…"; ` +
	`i=0; until [ -e "$HOME/${INJECTIONS_DONE_FILE}" ] || [ "$i" -ge ${INJECTIONS_WAIT_SECONDS} ]; do sleep 1; i=$((i + 1)); done; ` +
	`[ -e "$HOME/${INJECTIONS_DONE_FILE}" ] || echo "codebay: setup did not finish in time — starting anyway"; `;

/**
 * Never exec a binary that may not be there: the update injection unlinks `claude` while it
 * reinstalls, and an IDE-mode project image is free to ship no Claude Code at all — both used to
 * surface as a bare `command not found` under the "Waiting for codebay setup" line. The retry is
 * skipped once the sentinel exists, since no injection can be mid-reinstall by then and a missing
 * binary is permanent. No single quotes: this is spliced into the single-quoted tmux commands below.
 */
export const launchClaude = (permissionMode: ClaudePermissionMode): string =>
	// An agent run already owns this container's Claude state, so drop to a plain shell instead of
	// racing it. No single quotes: this whole string is spliced into the single-quoted tmux commands.
	`if [ -e "$HOME/${AGENT_RUN_MARKER}" ]; then ` +
	`echo "codebay: an agent run is driving Claude in this container — opening a shell instead."; ` +
	`echo "codebay: run claude yourself once it finishes, or watch it in the Agent log."; ` +
	`else ` +
	`if [ ! -e "$HOME/${INJECTIONS_DONE_FILE}" ]; then i=0; until command -v claude >/dev/null 2>&1 || [ "$i" -ge ${CLAUDE_BINARY_WAIT_SECONDS} ]; do sleep 1; i=$((i + 1)); done; fi; ` +
	// `$(…)` rather than `${VAR:+…}`: VS Code would substitute that form in the tasks.json command.
	`if command -v claude >/dev/null 2>&1; then claude ${claudePermissionFlags(permissionMode)} $([ -n "$${EFFORT_ENV_VAR}" ] && echo --effort "$${EFFORT_ENV_VAR}"); ` +
	`else echo "codebay: claude is not installed in this container — check the boot log, then Rebuild"; fi; ` +
	`fi; `;

/**
 * claude scans `~/.claude/ide/*.lock` once at startup and never retries, so it must not race
 * the code-server extension host writing that lock — hold it briefly until the bridge appears.
 * Bounded so an offline/uninstalled instance (lock never written) still yields a usable terminal.
 * No single quotes: this is spliced into the single-quoted tmux command string below. The probe
 * pipes ls through grep instead of globbing — tmux runs this under the user's default shell, and
 * zsh prints "no matches found" to the terminal on every unmatched-glob iteration.
 */
const WAIT_FOR_IDE_BRIDGE = `i=0; until ls "$HOME/.claude/ide/" 2>/dev/null | grep -q "\\.lock$" || [ "$i" -ge 30 ]; do sleep 1; i=$((i + 1)); done; `;

/**
 * The injections deliver `ANTHROPIC_*` (and host) env vars through `~/.bashrc`/`~/.zshrc`, which no
 * auto-launch path reads — ttyd runs `bash <script>` and tmux runs its command via `$SHELL -c`, both
 * non-interactive. LiteLLM first, so it wins over the manual override if both files somehow exist.
 * An explicit list, never a glob: tmux runs this under the user's shell, and zsh would print
 * "no matches found" when a file is absent.
 */
export const SOURCE_INJECTED_ENV = `for f in ${[
	CUSTOM_ENV_FILE,
	MODELS_ENV_FILE,
	HOST_ENV_FILE,
	EFFORT_ENV_FILE
]
	.map((name) => `"$HOME/${name}"`)
	.join(' ')}; do [ -r "$f" ] && . "$f"; done; `;

/** The label/`runOn` pair that identifies our task in a project's own tasks.json. */
const TERMINAL_TASK_LABEL = 'Terminal';

/**
 * Runs under tmux so Claude survives the browser closing — code-server reaps the
 * detached PTY, which only kills the tmux client. `-A` doubles as the run-once gate.
 */
const terminalTask = (permissionMode: ClaudePermissionMode) => ({
	label: TERMINAL_TASK_LABEL,
	type: 'shell',
	command:
		// `"$SHELL"` must reach tmux unexpanded; VS Code would substitute a `${…}` form first.
		`if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${TMUX_SESSION} '${WAIT_FOR_INJECTIONS}${WAIT_FOR_IDE_BRIDGE}${SOURCE_INJECTED_ENV}${launchClaude(permissionMode)}exec "$SHELL" -l'; fi; ` +
		// Without tmux there's no run-once gate, and folderOpen re-fires on every workspace load.
		'MARK="$HOME/' +
		TERMINAL_LAUNCHED_MARKER +
		'"; [ -e "$MARK" ] && exit 0; touch "$MARK"; ' +
		WAIT_FOR_INJECTIONS +
		WAIT_FOR_IDE_BRIDGE +
		SOURCE_INJECTED_ENV +
		launchClaude(permissionMode) +
		'exec ${env:SHELL} -l',
	presentation: { reveal: 'always', panel: 'shared', focus: true },
	runOptions: { runOn: 'folderOpen' },
	problemMatcher: []
});

const CODE_SERVER_USER_DIR = '~/.local/share/code-server/User';

/**
 * Seeds the file only when it's missing. `relaunchSurface` re-runs this launcher *after* the
 * injections have rewritten the theme id to the one the installed build uses, so an unconditional
 * copy would put the stale staged id back and re-arm the very cache mismatch this all exists to
 * avoid. A rebuild always gets a fresh container, so the staged defaults still land on every build.
 * `[ -f ]` rather than `cp -n`, which busybox coreutils don't reliably carry.
 */
const CODE_SERVER_APPLY_SETTINGS =
	`mkdir -p ${CODE_SERVER_USER_DIR}; ` +
	`[ -f ${CODE_SERVER_USER_DIR}/settings.json ] || ` +
	`cp -f \\"\\$PWD/.devcontainer/${CODE_SERVER_SETTINGS_FILE}\\" ` +
	`${CODE_SERVER_USER_DIR}/settings.json 2>/dev/null;`;

// Fully detached (redirects + </dev/null + &) because `devcontainer up` waits for postStart's
// pipes to close — an attached download would keep the whole boot on the Open VSX critical path.
const CODE_SERVER_INSTALL_EXT =
	`( ls -d ~/.local/share/code-server/extensions/${CLAUDE_CODE_EXTENSION_ID}-* >/dev/null 2>&1 || ` +
	`code-server --install-extension ${CLAUDE_CODE_EXTENSION_ID} ) ` +
	`>/tmp/code-server-ext.log 2>&1 </dev/null &`;

// Foreground variant for the advanced escape hatch: slower boot, but the extension is guaranteed
// active on the very first window.
const CODE_SERVER_INSTALL_EXT_BLOCKING =
	`( ls -d ~/.local/share/code-server/extensions/${CLAUDE_CODE_EXTENSION_ID}-* >/dev/null 2>&1 || ` +
	`code-server --install-extension ${CLAUDE_CODE_EXTENSION_ID} ) ` +
	`>/tmp/code-server-ext.log 2>&1; `;

// By default the extension installs in the background after launch (the first window may need a
// reload to activate it; the claude-code-ide-extension injection waits out this install as the fallback).
function codeServerLaunch(blockingExtInstall: boolean): string {
	return (
		`bash -c "${CODE_SERVER_APPLY_SETTINGS} ` +
		(blockingExtInstall ? CODE_SERVER_INSTALL_EXT_BLOCKING : '') +
		// The bare default image may not export SHELL, which the Terminal task needs.
		`export SHELL=\\"\${SHELL:-/bin/bash}\\"; ` +
		// Probes the port rather than the process list: every `pgrep -f` pattern that matches a
		// code-server daemon also matches this very shell (its own argv carries the nohup line
		// below), so a cmdline guard would skip the launch every time. Bracketing can't escape it
		// either — the payload text itself matches.
		`(exec 3<>/dev/tcp/127.0.0.1/${CODE_SERVER_PORT}) 2>/dev/null || ` +
		`nohup code-server --bind-addr 0.0.0.0:${CODE_SERVER_PORT} --auth none ` +
		`--disable-workspace-trust \\"\\$PWD\\" >/tmp/code-server.log 2>&1 &` +
		(blockingExtInstall ? '' : ` ${CODE_SERVER_INSTALL_EXT}`) +
		`"`
	);
}

/** Staged next to the config; ttyd runs it as its command so the nested quoting stays in a real file. */
const TTYD_LAUNCH_SCRIPT_FILE = 'codebay-terminal.sh';

/** The one `?arg=` value ttyd is allowed to act on; anything else falls through to Claude. */
export const TTYD_SHELL_ARG = 'shell';

/**
 * ttyd runs this per browser connection. `tmux -A` attaches to the shared `codebay` session
 * (or creates it), so Claude survives reconnects. No WAIT_FOR_IDE_BRIDGE — terminal mode has
 * no code-server extension host to race. Kept in a file so the tmux command's own quoting isn't
 * nested inside the postStartCommand's shell quoting.
 *
 * `$1` comes from the URL's `?arg=` (ttyd's --url-arg), so it is untrusted — hence a literal
 * compare and never an eval. The shell branch sits above the injections wait so the split view's
 * scratch shell opens immediately instead of blocking on Claude's boot sentinel.
 */
const ttydLaunchScript = (permissionMode: ClaudePermissionMode): string =>
	'#!/usr/bin/env bash\n' +
	'export SHELL="${SHELL:-/bin/bash}"\n' +
	`if [ "$1" = "${TTYD_SHELL_ARG}" ]; then\n` +
	'  if command -v tmux >/dev/null 2>&1; then\n' +
	`    exec tmux new-session -A -s ${TMUX_SHELL_SESSION}\n` +
	'  fi\n' +
	'  exec "$SHELL" -l\n' +
	'fi\n' +
	WAIT_FOR_INJECTIONS +
	'\n' +
	`if command -v tmux >/dev/null 2>&1; then\n` +
	`  exec tmux new-session -A -s ${TMUX_SESSION} '${SOURCE_INJECTED_ENV}${launchClaude(permissionMode)}exec "$SHELL" -l'\n` +
	'fi\n' +
	SOURCE_INJECTED_ENV +
	'\n' +
	launchClaude(permissionMode) +
	'\n' +
	'exec "$SHELL" -l\n';

// ttyd defaults to read-only, so --writable is required for keyboard input. Guarded by a port probe
// like code-server's, since `pgrep -x ttyd` matches any process named ttyd (even a passing
// `ttyd --version`) and `pgrep -f` matches this very shell's own argv.
const TTYD_LAUNCH =
	`bash -c "` +
	`export SHELL=\\"\${SHELL:-/bin/bash}\\"; ` +
	`command -v ttyd >/dev/null 2>&1 || exit 0; ` +
	`(exec 3<>/dev/tcp/127.0.0.1/${TTYD_PORT}) 2>/dev/null || ` +
	// --url-arg forwards the connection URL's `?arg=` into the launcher's argv, so one ttyd serves
	// both the Claude session and the split view's scratch shell (--writable is covered above).
	`nohup ttyd --port ${TTYD_PORT} --writable --url-arg ` +
	`bash \\"\\$PWD/.devcontainer/${TTYD_LAUNCH_SCRIPT_FILE}\\" >/tmp/ttyd.log 2>&1 &"`;

/**
 * The launcher `postStartCommand` runs, exposed so a host-side relaunch can reuse the exact
 * string rather than growing a second, driftable copy of "how the served surface is started".
 */
export function launchCommandFor(mode: InstanceMode): string {
	return mode === 'terminal'
		? TTYD_LAUNCH
		: codeServerLaunch(getOption('advanced_blocking_ext_install') === '1');
}

/**
 * Latched so the 5s preflight tick can't spam the console while the setup banner is up, but
 * still re-arms on recovery. Without this, a spawn that fails for a *platform* reason (Windows
 * can't exec an extensionless shim) is indistinguishable from the CLI simply not being installed.
 */
let cliProbeWarned = false;

export async function devcontainerCliAvailable(): Promise<boolean> {
	const argv = devcontainerBin();
	const available =
		(await spawnCapture([...argv, '--version'], { cwd: devcontainerCwd() })) !== null;
	if (!available && !cliProbeWarned) {
		console.warn(`⚠ devcontainer CLI probe failed — could not run: ${argv.join(' ')}`);
	}
	cliProbeWarned = !available;
	return available;
}

/**
 * Windows needs Developer Mode to *create* a symlink, and one EPERM rejects the whole `cp` — so
 * there we follow them instead, which needs no privilege. Git for Windows does the same by default
 * (`core.symlinks=false`). The count rides back out so the caller can say so in the boot log.
 */
export async function copyWorkspace(
	source: string,
	dest: string,
	ignore: Set<string>,
	dereference: boolean = process.platform === 'win32'
): Promise<{ dereferencedSymlinks: number }> {
	let dereferencedSymlinks = 0;
	await mkdir(dest, { recursive: true });
	await cp(source, dest, {
		recursive: true,
		dereference,
		// Otherwise cp rewrites each relative link as an absolute one back into the source folder.
		verbatimSymlinks: !dereference,
		filter: (src) => {
			if (ignore.has(basename(src))) return false;
			// Counted in the filter because cp offers no per-entry hook once the walk is underway.
			if (dereference && lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink()) {
				dereferencedSymlinks++;
			}
			return true;
		}
	});
	return { dereferencedSymlinks };
}

/** Strip // and /* *\/ comments and trailing commas from JSONC, respecting string literals. */
function stripJsonc(input: string): string {
	let out = '';
	let inString = false;
	let inLine = false;
	let inBlock = false;
	// Tracked inline rather than by regex, so commas inside string values are never touched.
	let lastComma = -1;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		const next = input[i + 1];
		if (inLine) {
			if (ch === '\n') {
				inLine = false;
				out += ch;
			}
			continue;
		}
		if (inBlock) {
			if (ch === '*' && next === '/') {
				inBlock = false;
				i++;
			}
			continue;
		}
		if (inString) {
			out += ch;
			if (ch === '\\') {
				out += next ?? '';
				i++;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			lastComma = -1;
			continue;
		}
		if (ch === '/' && next === '/') {
			inLine = true;
			i++;
			continue;
		}
		if (ch === '/' && next === '*') {
			inBlock = true;
			i++;
			continue;
		}
		if (ch === ',') {
			out += ch;
			lastComma = out.length - 1;
			continue;
		}
		if (ch === '}' || ch === ']') {
			if (lastComma !== -1) {
				out = out.slice(0, lastComma) + out.slice(lastComma + 1);
				lastComma = -1;
			}
			out += ch;
			continue;
		}
		out += ch;
		// Whitespace and stripped comments must not clear the pending comma, but real tokens do.
		if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') lastComma = -1;
	}
	return out;
}

/**
 * Follows the spec's precedence: `.devcontainer/devcontainer.json`, `.devcontainer.json`, then
 * the one-level-deep `.devcontainer/<folder>/devcontainer.json` form (first folder alphabetically).
 */
export function findDevcontainerConfig(dir: string): string | null {
	const nested = join(dir, '.devcontainer', 'devcontainer.json');
	if (existsSync(nested)) return nested;
	const flat = join(dir, '.devcontainer.json');
	if (existsSync(flat)) return flat;
	const root = join(dir, '.devcontainer');
	let entries;
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const name of entries
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.sort()) {
		const candidate = join(root, name, 'devcontainer.json');
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

const CODEBAY_CONFIG_NESTED = 'codebay.devcontainer.json';
const CODEBAY_CONFIG_FLAT = '.codebay.devcontainer.json';

/**
 * Sits in the same directory as the project's own config, which is what `--config` points the CLI at:
 * relative dockerfile/compose/feature paths resolve against that directory either way.
 */
export function overrideConfigPath(
	workspaceDir: string,
	canonical: string | null = findDevcontainerConfig(workspaceDir)
): string {
	if (!canonical) return join(workspaceDir, '.devcontainer', CODEBAY_CONFIG_NESTED);
	return basename(canonical) === '.devcontainer.json'
		? join(workspaceDir, CODEBAY_CONFIG_FLAT)
		: join(dirname(canonical), CODEBAY_CONFIG_NESTED);
}

type DevcontainerConfig = {
	image?: string;
	features?: Record<string, unknown>;
	appPort?: number | string | (number | string)[];
	forwardPorts?: (number | string)[];
	postStartCommand?: unknown;
	runArgs?: string[];
	containerEnv?: Record<string, string>;
	mounts?: unknown[];
	[key: string]: unknown;
};

/** An entry may be a bare port or a `host:container` string. */
function containerPortOf(entry: number | string): number {
	if (typeof entry === 'number') return entry;
	const last = entry.split(':').pop() ?? '';
	return Number.parseInt(last, 10);
}

/** Reads the project's own config (never Codebay's merged one); reserved ports are excluded. */
export async function readDeclaredContainerPorts(workspaceDir: string): Promise<number[]> {
	const target = findDevcontainerConfig(workspaceDir);
	if (!target) return [];
	let config: DevcontainerConfig;
	try {
		config = JSON.parse(stripJsonc(await readConfined(workspaceDir, target))) as DevcontainerConfig;
	} catch {
		return []; // unparseable here surfaces as a clear error later in writeOverrideConfig
	}

	const entries: (number | string)[] = [];
	if (Array.isArray(config.forwardPorts)) entries.push(...config.forwardPorts);
	if (Array.isArray(config.appPort)) entries.push(...config.appPort);
	else if (config.appPort !== undefined) entries.push(config.appPort);

	const ports = new Set<number>();
	for (const entry of entries) {
		const port = containerPortOf(entry);
		// Both reserved internal ports are excluded regardless of mode, so neither can be
		// double-mapped when writeOverrideConfig renders its own appPort entry for it.
		if (
			Number.isInteger(port) &&
			port > 0 &&
			port <= 65535 &&
			port !== CODE_SERVER_PORT &&
			port !== TTYD_PORT
		) {
			ports.add(port);
		}
	}
	return [...ports];
}

/** Maps `host.docker.internal` to the host so the in-container attention bridge resolves. */
const HOST_GATEWAY_ARG = '--add-host=host.docker.internal:host-gateway';

/** Off by default: the CLI runs a project's initializeCommand on the Codebay host, outside the sandbox. */
export const ALLOW_INITIALIZE_COMMAND_OPTION = 'advanced_allow_initialize_command';

/** What the boot log and the MCP descriptor name, so a user can find the toggle. */
export const ALLOW_INITIALIZE_COMMAND_SETTING = `Settings → Advanced → "${ALLOW_INITIALIZE_COMMAND_LABEL}"`;

export function initializeCommandAllowed(): boolean {
	return getOption(ALLOW_INITIALIZE_COMMAND_OPTION) === '1';
}

function parseProjectConfig(path: string, raw: string): DevcontainerConfig {
	let config: unknown;
	try {
		config = JSON.parse(stripJsonc(raw));
	} catch (err) {
		throw new Error(
			`Could not parse existing devcontainer.json at ${path}: ${(err as Error).message}`,
			{ cause: err }
		);
	}
	// The merge assigns keys onto it, which null, a primitive or an array can't take.
	if (typeof config !== 'object' || config === null || Array.isArray(config)) {
		throw new Error(
			`Could not parse existing devcontainer.json at ${path}: expected a JSON object`
		);
	}
	return config as DevcontainerConfig;
}

/** Sync so a rebuild can refuse a broken config before it cancels a run or touches the old container. */
export function validateProjectConfig(workspaceDir: string): void {
	const canonical = findDevcontainerConfig(workspaceDir);
	if (canonical) parseProjectConfig(canonical, readConfinedSync(workspaceDir, canonical));
}

/**
 * Merges the project's config (read-only) into a Codebay-owned sibling file that `devcontainer up
 * --override-config` boots from, so the project's own devcontainer.json never shows as modified in git.
 */
export async function writeOverrideConfig(
	workspaceDir: string,
	hostPort: number,
	forwards: PortForward[] = [],
	defaultImage: string = DEFAULT_IMAGE,
	mode: InstanceMode = 'ide',
	permissionMode: ClaudePermissionMode = 'default',
	envVars: { name: string; value: string }[] = [],
	claudeRestoreDir: string | null = null,
	allowInitializeCommand = false
): Promise<{
	imageSource: string;
	configPath: string | null;
	overrideConfigPath: string;
	initializeCommand: unknown;
	skipped: string[];
	notes: string[];
}> {
	const isTerminal = mode === 'terminal';
	const canonical = findDevcontainerConfig(workspaceDir);
	const target = overrideConfigPath(workspaceDir, canonical);
	let config: DevcontainerConfig = {};

	const hadConfig = canonical !== null;
	const imageSource = hadConfig ? 'local' : defaultImage;

	if (canonical) {
		const raw = await readConfined(workspaceDir, canonical);
		config = parseProjectConfig(canonical, raw);
		// A config restoreCanonicalConfig couldn't clean (injection committed, or no .git to restore
		// from) must not feed its baked-in injections back into the merge.
		if (raw.includes(OVERRIDE_FINGERPRINT)) stripLegacyInjections(config);
	} else {
		config.image = defaultImage;
	}

	// Local features are staged next to a subfolder-form config (the CLI only promises to resolve
	// `./`-descendant feature paths), and under `.devcontainer/` for the two classic forms.
	const featureRoot =
		dirname(target) === workspaceDir ? join(workspaceDir, '.devcontainer') : dirname(target);
	// A feature key is a config path the CLI resolves, not a host path: it must stay POSIX, or the
	// flat-config form (whose relative path spans a directory) emits a backslash Windows-only key.
	const featureKey = (dir: string) =>
		`./${relative(dirname(target), join(featureRoot, dir)).replaceAll(sep, '/')}`;
	const tmuxFeatureKey = featureKey(TMUX_FEATURE_DIR);
	const ttydFeatureKey = featureKey(TTYD_FEATURE_DIR);
	const claudeFeatureKey = featureKey(CLAUDE_FEATURE_DIR);
	const codeServerFeatureKey = featureKey(CODE_SERVER_FEATURE_DIR);

	// Terminal mode swaps code-server for ttyd; otherwise (tmux, tooling) the two are identical.
	// Claude Code: the default image needs the upstream features, while terminal mode on a
	// project-supplied image gets the local one, which installs only what that image lacks — the
	// upstream Node feature would run nvm, which any image setting NPM_CONFIG_PREFIX breaks on.
	// IDE mode on a project config stays hands-off: the project owns its tooling.
	const needsClaude = isTerminal || !hadConfig;
	// Codebay installs and launches code-server itself, so a project's own copy of the upstream
	// feature would only put the blocking entrypoint back (Codebay always overrode that key anyway).
	const carried = isTerminal ? null : dropUpstreamCodeServerFeature(config);
	config.features = {
		...(config.features ?? {}),
		...(isTerminal ? { [ttydFeatureKey]: {} } : { [codeServerFeatureKey]: carried!.options }),
		[tmuxFeatureKey]: {},
		...(needsClaude ? { [GITHUB_CLI_FEATURE]: {} } : {}),
		...(!hadConfig
			? { [NODE_FEATURE]: {}, [CLAUDE_CODE_FEATURE]: {} }
			: isTerminal
				? { [claudeFeatureKey]: {} }
				: {})
	};

	// The CLI runs initializeCommand on the Codebay host, outside the sandbox, so a cloned repo (or a
	// container rewriting its own config before a rebuild) only gets to supply one when opted in.
	const initializeCommand = config.initializeCommand;
	if (!allowInitializeCommand) delete config.initializeCommand;

	const servedPort = isTerminal ? TTYD_PORT : CODE_SERVER_PORT;
	// Rendered from scratch rather than merged, so removing a forward actually drops its mapping.
	// The served port stays loopback even under HOST=0.0.0.0 — neither code-server nor ttyd has
	// auth of its own, so the LAN reaches it only through the Basic-Auth-gated /p/:id/ proxy.
	config.appPort = [
		`127.0.0.1:${hostPort}:${servedPort}`,
		...forwards.map((f) => `${PUBLISH_HOST}:${f.host_port}:${f.container_port}`)
	];

	// host.docker.internal isn't automatic on Colima/Linux Docker.
	const runArgs = new Set(Array.isArray(config.runArgs) ? config.runArgs : []);
	runArgs.add(HOST_GATEWAY_ARG);
	config.runArgs = [...runArgs];

	const launch = launchCommandFor(mode);
	const existing = config.postStartCommand;
	config.postStartCommand =
		typeof existing === 'string' && existing.trim() ? `${existing} && ${launch}` : launch;

	// Baked onto the container at creation, so every process inherits it (broader than remoteEnv).
	// The user's configured names win; a project's own containerEnv keys are otherwise preserved.
	if (envVars.length) {
		config.containerEnv = {
			...(config.containerEnv ?? {}),
			...Object.fromEntries(envVars.map((v) => [v.name, v.value]))
		};
	}

	// Read-only so the container can't rewrite its own history; claude-history copies out of it.
	// Our entry is re-rendered rather than merged (like appPort) so it can never accumulate, while
	// the project's own mounts — string or object form — pass through untouched.
	if (claudeRestoreDir) {
		const existingMounts = Array.isArray(config.mounts) ? config.mounts : [];
		config.mounts = [
			...existingMounts.filter((m) => !isClaudeRestoreMount(m)),
			// Docker Desktop takes a Windows path with forward slashes; a backslash would have to
			// survive both JSON escaping and the CLI's comma-separated --mount parser.
			`source=${claudeRestoreDir.replaceAll('\\', '/')},target=${CLAUDE_RESTORE_MOUNT},type=bind,readonly`
		];
	}

	await writeConfined(workspaceDir, target, JSON.stringify(config, null, 2) + '\n');
	// The CLI rewrites its lockfile beside the config with a plain write, which would follow a link.
	for (const lockfile of ['devcontainer-lock.json', '.devcontainer-lock.json']) {
		await removeUnlessRegular(workspaceDir, join(dirname(target), lockfile));
	}
	const skipped: string[] = [];

	if (isTerminal) {
		await writeLocalFeature(
			workspaceDir,
			featureRoot,
			TTYD_FEATURE_DIR,
			TTYD_FEATURE_METADATA,
			TTYD_FEATURE_INSTALL
		);
		await writeTerminalLaunchScript(workspaceDir, permissionMode);
	} else {
		await writeLocalFeature(
			workspaceDir,
			featureRoot,
			CODE_SERVER_FEATURE_DIR,
			CODE_SERVER_FEATURE_METADATA,
			CODE_SERVER_FEATURE_INSTALL
		);
		// Staged next to the config; codeServerLaunch copies it into the user-data dir on first start.
		await writeConfined(
			workspaceDir,
			join(workspaceDir, '.devcontainer', CODE_SERVER_SETTINGS_FILE),
			JSON.stringify(CODE_SERVER_SETTINGS, null, 2) + '\n'
		);
		// The VS Code Terminal task is code-server-only; ttyd runs its own launcher script instead.
		await skipIfUnsafe(skipped, 'the VS Code Terminal task', () =>
			writeTerminalTask(workspaceDir, permissionMode)
		);
	}

	await writeLocalFeature(
		workspaceDir,
		featureRoot,
		TMUX_FEATURE_DIR,
		TMUX_FEATURE_METADATA,
		TMUX_FEATURE_INSTALL
	);

	if (isTerminal && hadConfig) {
		await writeLocalFeature(
			workspaceDir,
			featureRoot,
			CLAUDE_FEATURE_DIR,
			CLAUDE_FEATURE_METADATA,
			CLAUDE_FEATURE_INSTALL
		);
	}

	await skipIfUnsafe(skipped, 'the git excludes', () => writeLocalGitExclude(workspaceDir));

	return {
		imageSource,
		configPath: canonical,
		overrideConfigPath: target,
		initializeCommand,
		skipped,
		notes: carried?.notes ?? []
	};
}

/** Neither extra is worth failing a boot over, e.g. for a project whose `.vscode` is a link elsewhere. */
async function skipIfUnsafe(
	skipped: string[],
	what: string,
	write: () => Promise<void>
): Promise<void> {
	try {
		await write();
	} catch (err) {
		if (!(err instanceof UnsafeWorkspacePathError)) throw err;
		skipped.push(`${what}: ${err.message}`);
	}
}

/** Where the instance's host-side Claude mirror is mounted, for `claude-history` to restore from. */
export const CLAUDE_RESTORE_MOUNT = '/codebay/claude-restore';

/** Matches our own entry in either devcontainer.json mount form, so the rewrite stays idempotent. */
function isClaudeRestoreMount(mount: unknown): boolean {
	if (typeof mount === 'string') return mount.split(',').includes(`target=${CLAUDE_RESTORE_MOUNT}`);
	return (
		typeof mount === 'object' &&
		mount !== null &&
		(mount as { target?: unknown }).target === CLAUDE_RESTORE_MOUNT
	);
}

/**
 * Codebay's own install honours the upstream `version` and `extensions` options; every other one
 * configured the entrypoint Codebay drops, so the boot log says which were ignored.
 */
function dropUpstreamCodeServerFeature(config: DevcontainerConfig): {
	options: Record<string, string>;
	notes: string[];
} {
	const options: Record<string, string> = {};
	const notes: string[] = [];
	for (const [key, value] of Object.entries(config.features ?? {})) {
		if (!UPSTREAM_CODE_SERVER_FEATURE.test(key)) continue;
		delete config.features![key];
		// A bare string is the spec's shorthand for the `version` option.
		const given = typeof value === 'string' ? { version: value } : value;
		const ignored: string[] = [];
		const object = typeof given === 'object' && given !== null && !Array.isArray(given);
		for (const [name, v] of Object.entries(object ? given : {})) {
			if (name === 'version' && typeof v === 'string') options.codeServerVersion = v;
			else if (name === 'extensions' && typeof v === 'string') options.codeServerExtensions = v;
			else ignored.push(name);
		}
		notes.push(
			`Replaced ${key} with Codebay's own code-server install` +
				(ignored.length ? `; ignored its options: ${ignored.join(', ')}` : '')
		);
	}
	return { options, notes };
}

/** `codebay-tmux` has been injected into every config this manager has ever written. */
const OVERRIDE_FINGERPRINT = TMUX_FEATURE_DIR;

/** Where a destructive restore stashes the pre-restore file, in case it held user edits. */
const LEGACY_BACKUP_SUFFIX = '.codebay-backup';

/**
 * Removes what the legacy in-place scheme baked into a config that git couldn't restore — left as
 * merge input, the stale features would resurrect and the launcher would chain onto itself.
 */
function stripLegacyInjections(config: DevcontainerConfig): void {
	dropUpstreamCodeServerFeature(config);
	if (config.features) {
		for (const key of Object.keys(config.features)) {
			if (
				key.includes(TMUX_FEATURE_DIR) ||
				key.includes(TTYD_FEATURE_DIR) ||
				key.includes(CLAUDE_FEATURE_DIR) ||
				key.includes(CODE_SERVER_FEATURE_DIR)
			) {
				delete config.features[key];
			}
		}
	}
	if (typeof config.postStartCommand === 'string') {
		const cmd = config.postStartCommand;
		// The legacy launcher was always appended last, as a `bash -c "…nohup code-server/ttyd…"` tail.
		const start = cmd.lastIndexOf('bash -c "');
		if (start !== -1 && /nohup (?:code-server|ttyd) /.test(cmd.slice(start))) {
			const head = cmd
				.slice(0, start)
				.replace(/\s*&&\s*$/, '')
				.trim();
			if (head) config.postStartCommand = head;
			else delete config.postStartCommand;
		}
	}
}

/**
 * Undoes the legacy scheme that overwrote the project's own devcontainer.json in place: restores
 * the tracked file (or deletes the one Codebay created) so the instance's git status comes clean.
 * `'unknown'` means git itself failed to answer, so the caller should retry on the next rebuild.
 */
export async function restoreCanonicalConfig(
	workspaceDir: string
): Promise<'restored' | 'deleted' | 'none' | 'unknown'> {
	const canonical = findDevcontainerConfig(workspaceDir);
	if (!canonical) return 'none';

	let content: string;
	try {
		content = await readConfined(workspaceDir, canonical);
	} catch (err) {
		if (err instanceof UnsafeWorkspacePathError) throw err;
		return 'none';
	}
	if (!content.includes(OVERRIDE_FINGERPRINT)) return 'none';

	// Only a real .git directory can vouch for the file's provenance (same check as the excludes).
	if (!isRealGitDir(workspaceDir)) return 'none';

	const relPath = relative(workspaceDir, canonical);
	const tracked = await isTrackedFile(workspaceDir, relPath);
	if (tracked === null) return 'unknown'; // never destroy a config on a guess

	// The file may hold user edits on top of the injection — stash it before anything destructive.
	const backup = canonical + LEGACY_BACKUP_SUFFIX;
	const dropBackup = () => unlinkConfined(workspaceDir, backup).catch(() => {});
	try {
		await writeConfined(workspaceDir, backup, content);
	} catch {
		// Best-effort: a failed backup shouldn't block the migration itself.
	}

	if (tracked) {
		if (!(await restoreTrackedFile(workspaceDir, relPath))) {
			await dropBackup();
			return 'unknown';
		}
		const after = await readConfined(workspaceDir, canonical).catch(() => null);
		if (after === content) {
			// The injection was committed inside the instance, so git has nothing cleaner to offer;
			// stripLegacyInjections keeps it out of the merge instead.
			await dropBackup();
			return 'none';
		}
		return 'restored';
	}

	// Fingerprinted but untracked: Codebay created it for a config-less project — remove it so the
	// next merge falls back to the default image again.
	try {
		await unlinkConfined(workspaceDir, canonical);
	} catch {
		await dropBackup();
		return 'unknown';
	}
	return 'deleted';
}

/**
 * The container has no global gitignore, so files the host hides globally would
 * otherwise surface in its git status. Mirrors git's own resolution order.
 */
async function readHostGlobalExcludes(): Promise<string> {
	const expand = (p: string) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);
	const configured = await spawnCapture([
		'git',
		'config',
		'--global',
		'--get',
		'core.excludesFile'
	]);
	const path = configured
		? expand(configured)
		: process.env.XDG_CONFIG_HOME
			? join(process.env.XDG_CONFIG_HOME, 'git', 'ignore')
			: join(homedir(), '.config', 'git', 'ignore');
	if (!existsSync(path)) return '';
	try {
		return await readFile(path, 'utf8');
	} catch {
		return '';
	}
}

function stripManagedBlock(text: string): string {
	const start = text.indexOf(EXCLUDE_MARKER_START);
	if (start === -1) return text;
	const endMarker = text.indexOf(EXCLUDE_MARKER_END, start);
	// A truncated block (no closing marker) is dropped from the opening marker onward.
	if (endMarker === -1) return text.slice(0, start);
	return text.slice(0, start) + text.slice(endMarker + EXCLUDE_MARKER_END.length);
}

/** Uses `.git/info/exclude` rather than `.gitignore` so the project's own file stays untouched. */
async function writeLocalGitExclude(workspaceDir: string): Promise<void> {
	// Only a real .git directory has info/exclude; a submodule/worktree .git file doesn't.
	if (!isRealGitDir(workspaceDir)) return;

	const excludePath = join(workspaceDir, '.git', 'info', 'exclude');

	let existing = '';
	if (existsSync(excludePath)) {
		try {
			existing = await readConfined(workspaceDir, excludePath);
		} catch {
			existing = '';
		}
	}
	existing = stripManagedBlock(existing).trim();

	const globalExcludes = (await readHostGlobalExcludes()).trim();
	const block = [
		EXCLUDE_MARKER_START,
		'# Files the manager injects into the copied workspace.',
		...MANAGER_GIT_EXCLUDES,
		...(globalExcludes
			? ['# Replicated from the host global git excludes (core.excludesFile).', globalExcludes]
			: []),
		EXCLUDE_MARKER_END,
		''
	].join('\n');

	await writeConfined(workspaceDir, excludePath, existing ? `${existing}\n\n${block}` : block);
}

/** `lstat`, so a `.git` symlinked elsewhere is never mistaken for the workspace's own repo. */
function isRealGitDir(workspaceDir: string): boolean {
	return lstatSync(join(workspaceDir, '.git'), { throwIfNoEntry: false })?.isDirectory() === true;
}

async function writeLocalFeature(
	workspaceDir: string,
	featureRoot: string,
	name: string,
	metadata: object,
	install: string
): Promise<void> {
	const dir = join(featureRoot, name);
	await writeConfined(
		workspaceDir,
		join(dir, 'devcontainer-feature.json'),
		JSON.stringify(metadata, null, 2) + '\n'
	);
	await writeConfined(workspaceDir, join(dir, 'install.sh'), install, 0o755);
}

/** Staged next to the config; TTYD_LAUNCH runs it as ttyd's command. */
async function writeTerminalLaunchScript(
	workspaceDir: string,
	permissionMode: ClaudePermissionMode
): Promise<void> {
	const path = join(workspaceDir, '.devcontainer', TTYD_LAUNCH_SCRIPT_FILE);
	await writeConfined(workspaceDir, path, ttydLaunchScript(permissionMode), 0o755);
}

/** Replaces the managed task rather than skipping it, so a rebuild picks up command changes. */
async function writeTerminalTask(
	workspaceDir: string,
	permissionMode: ClaudePermissionMode
): Promise<void> {
	const tasksPath = join(workspaceDir, '.vscode', 'tasks.json');
	let config: { version?: string; tasks?: unknown[] } = {};

	if (existsSync(tasksPath)) {
		try {
			config = JSON.parse(stripJsonc(await readConfined(workspaceDir, tasksPath)));
		} catch {
			config = {};
		}
	}

	config.version = config.version ?? '2.0.0';
	const tasks = Array.isArray(config.tasks) ? config.tasks : [];

	const isManagedTask = (t: unknown) =>
		typeof t === 'object' &&
		t !== null &&
		(t as Record<string, unknown>).label === TERMINAL_TASK_LABEL &&
		((t as Record<string, { runOn?: string }>).runOptions?.runOn ?? '') === 'folderOpen';
	config.tasks = [...tasks.filter((t) => !isManagedTask(t)), terminalTask(permissionMode)];

	await writeConfined(workspaceDir, tasksPath, JSON.stringify(config, null, 2) + '\n');
}

export interface UpResult {
	outcome: string;
	containerId?: string;
	remoteUser?: string;
	remoteWorkspaceFolder?: string;
	message?: string;
	description?: string;
}

/** `configPath` is the project's own config (`--config`), `overrideConfigPath` the Codebay-owned one. */
type UpOptions = { noCache?: boolean; configPath?: string; overrideConfigPath?: string };

export function devcontainerUpArgs(workspaceDir: string, opts: UpOptions = {}) {
	const args = [
		...devcontainerBin(),
		'up',
		'--workspace-folder',
		workspaceDir,
		'--remove-existing-container'
	];
	// --config rejects any basename but devcontainer.json/.devcontainer.json, so the Codebay-owned
	// file rides --override-config; --config only pins which path relative resolution is based on.
	if (opts.configPath) args.push('--config', opts.configPath);
	if (opts.overrideConfigPath) args.push('--override-config', opts.overrideConfigPath);
	// Only takes effect because --remove-existing-container drops the container before the build.
	if (opts.noCache) args.push('--build-no-cache');
	return args;
}

/** Defaults only — the spread lets an explicit user env win. BuildKit is standard on modern
 * daemons; forcing it here just keeps feature-layer caching on older ones. */
export function devcontainerUpEnv(): Record<string, string | undefined> {
	// Escape hatch for daemons where forcing BuildKit breaks builds (old builders, classic compose).
	if (getOption('advanced_no_buildkit') === '1') return dockerEnv();
	return { DOCKER_BUILDKIT: '1', COMPOSE_DOCKER_CLI_BUILD: '1', ...dockerEnv() };
}

/** Streams all output to `onLog` and returns the parsed final result line. */
export async function devcontainerUp(
	workspaceDir: string,
	onLog: (chunk: string) => void,
	opts: UpOptions = {}
): Promise<UpResult> {
	const proc = Bun.spawn(devcontainerUpArgs(workspaceDir, opts), {
		cwd: devcontainerCwd(),
		stdout: 'pipe',
		stderr: 'pipe',
		env: devcontainerUpEnv()
	});

	let stdoutText = '';
	const pump = async (stream: ReadableStream<Uint8Array>, capture: boolean) => {
		const decoder = new TextDecoder();
		for await (const bytes of stream) {
			const text = decoder.decode(bytes, { stream: true });
			if (capture) stdoutText += text;
			onLog(text);
		}
	};

	await Promise.all([pump(proc.stdout, true), pump(proc.stderr, false)]);
	await proc.exited;

	// The CLI prints log lines plus a final JSON result; find the last JSON object.
	const lines = stdoutText
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		if (line && line.startsWith('{')) {
			try {
				return JSON.parse(line) as UpResult;
			} catch {
				// keep scanning earlier lines
			}
		}
	}
	throw new Error('devcontainer up did not return a result. See logs for details.');
}
