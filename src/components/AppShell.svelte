<script lang="ts">
	import type { Instance, InstanceFilter, Preflight } from '../types.ts';
	import { findAvatar, type AvatarArt } from '../avatars/index.ts';
	import { tick } from 'svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import { nextTabIndex } from '../lib/tab-nav.ts';
	import DashboardView from './DashboardView.svelte';
	import DropZone from './DropZone.svelte';
	import IdeBar from './IdeBar.svelte';
	import IdeLoader from './IdeLoader.svelte';
	import TerminalSplit from './TerminalSplit.svelte';
	import { playChime, unlockAudio } from '../sound.ts';
	import { tabShortcutsEnabled } from '../settings.ts';
	import { liveStream } from '../live.ts';
	import { apiPost } from '../api.ts';
	import { syncTheme } from '../theme.ts';
	import toast, { Toaster } from 'svelte-french-toast';
	import { TOAST_OPTIONS } from '../toast.ts';
	import { filesFrom, uploadFile } from '../lib/upload.ts';
	import { surfaceUrl } from '../lib/surface.ts';
	import { parseFrameMessage, type FrameConfig } from '../lib/frame-bridge.ts';

	// `snapshot` seeds the live state so neither view renders a loading flash first.
	let {
		preflight,
		initialPath,
		snapshot,
		pet,
		filter
	}: {
		preflight: Preflight;
		initialPath: string;
		snapshot: Instance[];
		pet?: AvatarArt;
		filter: InstanceFilter;
	} = $props();

	// Seeding from the SSR snapshot is intentional — the live stream overwrites it.
	// svelte-ignore state_referenced_locally
	let instances = $state<Instance[]>(snapshot);
	// Auth is preserved across stream updates because it's only ever probed at SSR.
	// svelte-ignore state_referenced_locally
	let livePreflight = $state<Preflight>(preflight);
	// Seeded from SSR, then updated live so changing the pet in settings swaps the header without a reload.
	// svelte-ignore state_referenced_locally
	let livePet = $state<AvatarArt | undefined>(pet);
	// Owned here (not in DashboardView) so it survives the dashboard↔IDE tab switches that remount the view.
	// svelte-ignore state_referenced_locally
	let liveFilter = $state<InstanceFilter>(filter);
	// svelte-ignore state_referenced_locally
	let loaded = $state(snapshot.length > 0);
	const running = $derived(instances.filter((i) => i.status === 'running'));

	// Seeded from the SSR snapshot like `instances` above — the live stream overwrites it.
	// svelte-ignore state_referenced_locally
	let attention = $state<Record<string, 'done' | 'waiting' | null>>(
		Object.fromEntries(snapshot.map((i) => [i.id, i.attention]))
	);

	let editingId = $state<string | null>(null);
	let editingName = $state('');

	// The tab only vanishes once the stream drops the instance from `running`, so the
	// button stays disabled across the round-trip rather than flickering back to armed.
	const stopping = new SvelteSet<string>();

	async function stopTab(id: string) {
		if (stopping.has(id)) return;
		stopping.add(id);
		try {
			await apiPost(`/api/instances/${id}/stop`, undefined, 'Failed to stop instance');
			// The live stream removes the tab once the container is down.
		} catch (err) {
			toast.error((err as Error).message);
			stopping.delete(id);
		}
	}

	function startRename(instance: Instance) {
		editingId = instance.id;
		editingName = instance.name;
	}

	function cancelRename() {
		editingId = null;
		editingName = '';
	}

	async function commitRename(id: string) {
		const name = editingName.trim();
		const original = instances.find((i) => i.id === id)?.name;
		// Nothing to do on an empty or unchanged name — just close the editor.
		if (!name || name === original) {
			cancelRename();
			return;
		}
		cancelRename();
		try {
			await apiPost(`/api/instances/${id}/rename`, { name }, 'Failed to rename');
			// The live stream reflects the new name.
		} catch (err) {
			toast.error((err as Error).message);
		}
	}

	// Optimistic local update + best-effort persist; the broadcast echo reconciles every open tab.
	function setFilter(v: InstanceFilter) {
		liveFilter = v;
		void apiPost('/api/settings/filter', { value: v }).catch(() => {
			/* best-effort — the in-memory value already reflects the choice */
		});
	}

	// Mochi has no client router, and a document reload would tear down the code-server iframes.
	// svelte-ignore state_referenced_locally
	let path = $state(initialPath);
	const onIde = $derived(path.startsWith('/ide'));
	const requestedId = $derived(path.startsWith('/ide/') ? path.slice('/ide/'.length) : '');
	// Falls back to the first running instance, for arriving at one that has since stopped.
	const active = $derived(
		onIde ? (running.some((i) => i.id === requestedId) ? requestedId : (running[0]?.id ?? '')) : ''
	);

	function navigate(to: string) {
		if (to === path) return;
		history.pushState({}, '', to);
		path = to;
	}

	// Modifier clicks, new-tab targets, and other routes must fall through to a full navigation.
	$effect(() => {
		function onClick(e: MouseEvent) {
			if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
				return;
			const anchor = (e.target as Element | null)?.closest?.('a');
			if (!anchor) return;
			const href = anchor.getAttribute('href');
			if (!href || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
			const url = new URL(href, location.href);
			if (url.origin !== location.origin) return;
			if (url.pathname === '/' || url.pathname.startsWith('/ide/')) {
				e.preventDefault();
				navigate(url.pathname);
			}
		}
		document.addEventListener('click', onClick);
		return () => document.removeEventListener('click', onClick);
	});

	$effect(() => {
		function onPop() {
			path = location.pathname;
		}
		window.addEventListener('popstate', onPop);
		return () => window.removeEventListener('popstate', onPop);
	});

	// Native unsaved-changes guard: a reload/close/external-nav tears down the code-server
	// iframes and loses in-editor state. In-app /↔/ide transitions are pushState (no unload)
	// and Settings/Details links open in new tabs, so this only fires on a true teardown.
	$effect(() => {
		if (running.length === 0) return;
		function onBeforeUnload(e: BeforeUnloadEvent) {
			e.preventDefault();
			e.returnValue = '';
		}
		window.addEventListener('beforeunload', onBeforeUnload);
		return () => window.removeEventListener('beforeunload', onBeforeUnload);
	});

	// Mounted lazily, then kept mounted (hidden via CSS) so the editor survives tab switches.
	const visited = new SvelteSet<string>();
	$effect(() => {
		if (active) visited.add(active);
	});

	// Until `load` fires, a loader overlays the pane so a fresh IDE isn't blank white.
	const loadedFrames = new SvelteSet<string>();

	// `running` only means the container is up; mounting before code-server binds its
	// port renders the proxy's 503. Sticky, so a later probe blip can't tear down a live editor.
	const everReady = new SvelteSet<string>();

	// Kept separate from `everReady` so that stays an honest record of what the probe reported.
	const forced = new SvelteSet<string>();
	const mountable = (id: string) => everReady.has(id) || forced.has(id);

	const STALLED_AFTER_MS = 10_000;

	const activeInstance = $derived(running.find((i) => i.id === active));

	const frames: Record<string, HTMLIFrameElement | null> = {};

	// Each editor sits on its own origin, opened by a single-use ticket minted per mount; the
	// URL doubles as the key that remounts the iframe, since re-pointing `src` on a live element
	// would push a parent session-history entry and break the shell's back button.
	const frameSrc = new SvelteMap<string, string>();
	const minting = new SvelteSet<string>();
	// Left to the reload button rather than retried, so a persistent failure isn't a toast loop.
	const mintFailed = new SvelteSet<string>();

	const frameOrigin = (id: string): string | null => {
		const src = frameSrc.get(id);
		return src ? new URL(src).origin : null;
	};

	async function mintFrame(id: string) {
		minting.add(id);
		try {
			frameSrc.set(id, await surfaceUrl(id, 'frame'));
		} catch (err) {
			mintFailed.add(id);
			toast.error((err as Error).message);
		} finally {
			minting.delete(id);
		}
	}

	$effect(() => {
		for (const inst of running) {
			if (inst.mode === 'terminal' || !visited.has(inst.id) || !mountable(inst.id)) continue;
			if (frameSrc.has(inst.id) || minting.has(inst.id) || mintFailed.has(inst.id)) continue;
			void mintFrame(inst.id);
		}
	});

	// A pane opened with "Open anyway" before code-server was up is stuck on the proxy's 503
	// forever, and a document reload would tear down every other tab's editor.
	function reloadActive() {
		const inst = activeInstance;
		if (!inst || inst.mode === 'terminal') return;
		loadedFrames.delete(inst.id);
		mintFailed.delete(inst.id);
		frameSrc.delete(inst.id);
	}

	$effect(() => {
		document.title = onIde && activeInstance ? `${activeInstance.name} — Codebay` : 'Codebay';
	});

	// Alt+1-9 switches tabs. Alt, specifically: Cmd/Ctrl+digit is reserved by the browser
	// for its own tabs and can't be intercepted, and Ctrl+Alt is AltGr on many European
	// layouts, so it would collide with typing punctuation.
	function jumpToDigit(digit: string, fromFrame: boolean): boolean {
		if (editingId || !tabShortcutsEnabled()) return false;
		const next = nextTabIndex(
			running.findIndex((i) => i.id === active),
			digit,
			running.length
		);
		const target = next === null ? undefined : running[next];
		if (!target) return false;
		navigate(`/ide/${target.id}`);
		// Came from inside an editor, so land inside the next one rather than dumping
		// focus on the body — after a tick, once the destination pane is no longer hidden.
		if (fromFrame) void tick().then(() => frames[target.id]?.focus());
		return true;
	}

	// Capture phase, so it lands before xterm.js in the terminal panes.
	$effect(() => {
		if (!onIde) return;
		function onKey(e: KeyboardEvent) {
			if (!e.altKey || e.ctrlKey || e.metaKey) return;
			// `code`, not `key`: Alt+digit emits punctuation on macOS layouts.
			const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
			if (!digit || !jumpToDigit(digit, false)) return;
			e.preventDefault();
			e.stopPropagation();
		}
		window.addEventListener('keydown', onKey, { capture: true });
		return () => window.removeEventListener('keydown', onKey, { capture: true });
	});

	// Joined rather than an array so the value compares equal across reconcile ticks.
	const framedTabIds = $derived(
		running
			.filter((i) => i.mode !== 'terminal' && loadedFrames.has(i.id))
			.map((i) => i.id)
			.join(' ')
	);

	/** The editor can't read this shell's settings, so it is told whether, and how far, to intercept. */
	function sendFrameConfig(id: string, tabCount: number) {
		const origin = frameOrigin(id);
		const win = frames[id]?.contentWindow;
		if (!origin || !win) return;
		const msg: FrameConfig = {
			type: 'codebay:config',
			tabShortcuts: tabShortcutsEnabled(),
			tabCount
		};
		win.postMessage(msg, origin);
	}

	$effect(() => {
		const count = running.length;
		for (const id of framedTabIds.split(' ').filter(Boolean)) sendFrameConfig(id, count);
	});

	// A focused iframe never bubbles keydown to the parent, and the editor is cross-origin, so a
	// script the instance origin injects forwards Alt+digit here. The container controls that
	// origin, so a message is only honoured from the active pane's own frame and origin.
	$effect(() => {
		function onMessage(e: MessageEvent) {
			const msg = parseFrameMessage(e.data);
			if (!msg) return;
			const id = Object.keys(frames).find((k) => e.source && frames[k]?.contentWindow === e.source);
			if (!id || e.origin !== frameOrigin(id)) return;
			if (msg.type === 'codebay:ready') {
				sendFrameConfig(id, running.length);
				return;
			}
			// A real keystroke in the frame focuses it and activates this document too, so a
			// container posting on its own, without the user typing into it, switches nothing.
			const typing =
				document.activeElement === frames[id] && navigator.userActivation?.isActive !== false;
			if (onIde && id === active && typing) jumpToDigit(msg.digit, true);
		}
		// The toggle lives in another tab's settings page, so its change only arrives as a storage event.
		function onStorage() {
			for (const id of framedTabIds.split(' ').filter(Boolean)) sendFrameConfig(id, running.length);
		}
		window.addEventListener('message', onMessage);
		window.addEventListener('storage', onStorage);
		return () => {
			window.removeEventListener('message', onMessage);
			window.removeEventListener('storage', onStorage);
		};
	});

	// Browsers block audio until the page has been interacted with.
	$effect(() => {
		window.addEventListener('pointerdown', unlockAudio);
		window.addEventListener('keydown', unlockAudio);
		return () => {
			window.removeEventListener('pointerdown', unlockAudio);
			window.removeEventListener('keydown', unlockAudio);
		};
	});

	// Sequential, so the response order (and the toast order) matches the drop order.
	async function handleUpload(id: string, files: File[]) {
		for (const file of files) {
			try {
				const saved = await uploadFile(id, file);
				toast.success(`Saved ${saved.containerPath}`);
				void navigator.clipboard.writeText(saved.containerPath).catch(() => {});
			} catch (err) {
				toast.error((err as Error).message);
			}
		}
	}

	let dropping = $state(false);

	function onDrop(e: DragEvent) {
		e.preventDefault();
		dropping = false;
		void handleUpload(active, filesFrom(e.dataTransfer));
	}

	// Covering the code-server iframe hijacks VS Code's own drops, so there only the tab takes a
	// file; a terminal pane lives in this document and gets the full overlay.
	$effect(() => {
		if (!livePreflight.uploadEnabled || !onIde) return;
		const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false;
		const enter = (e: DragEvent) => {
			if (hasFiles(e)) dropping = true;
		};
		// A drop target already claimed the drag; anywhere else refuses it, since the browser's
		// default is to open the file in a new tab.
		const over = (e: DragEvent) => {
			if (!hasFiles(e) || e.defaultPrevented) return;
			e.preventDefault();
			e.dataTransfer!.dropEffect = 'none';
		};
		const drop = (e: DragEvent) => {
			if (hasFiles(e)) e.preventDefault();
			dropping = false;
		};
		const leave = (e: DragEvent) => {
			if (e.relatedTarget === null) dropping = false;
		};
		// Capture phase: only fires for events that originate in the parent document (xterm's
		// textarea, the tab bar) — paste inside the iframe never reaches here.
		const paste = (e: ClipboardEvent) => {
			const files = filesFrom(e.clipboardData);
			if (files.length && active) {
				e.preventDefault();
				void handleUpload(active, files);
			}
		};
		window.addEventListener('dragenter', enter);
		window.addEventListener('dragover', over);
		window.addEventListener('dragleave', leave);
		window.addEventListener('drop', drop);
		window.addEventListener('paste', paste, true);
		return () => {
			window.removeEventListener('dragenter', enter);
			window.removeEventListener('dragover', over);
			window.removeEventListener('dragleave', leave);
			window.removeEventListener('drop', drop);
			window.removeEventListener('paste', paste, true);
		};
	});

	$effect(() => {
		// The re-seed after a reconnect is a baseline, not a change — otherwise it replays chimes.
		let primed = false;
		return liveStream(
			(msg) => {
				if (msg.type === 'preflight') {
					livePreflight = { ...livePreflight, docker: msg.data.docker, cli: msg.data.cli };
					return;
				}
				if (msg.type === 'pet') {
					livePet = findAvatar(msg.data.name ?? undefined);
					return;
				}
				if (msg.type === 'filter') {
					liveFilter = msg.data.value;
					return;
				}
				if (msg.type === 'default-mode') {
					livePreflight = { ...livePreflight, defaultMode: msg.data.mode };
					return;
				}
				if (msg.type === 'upload-enabled') {
					livePreflight = { ...livePreflight, uploadEnabled: msg.data.enabled };
					return;
				}
				if (msg.type === 'theme') {
					syncTheme(msg.data.value);
					return;
				}
				if (msg.type === 'run') {
					// Its own frame because run progress ticks far faster than the instance list
					// reconciles, so patch the one instance rather than waiting for a whole list.
					const summary = msg.data;
					instances = instances.map((i) =>
						i.id === summary.instance_id
							? { ...i, active_run: summary.finished_at ? null : summary }
							: i
					);
					return;
				}
				if (msg.type === 'health') {
					// A tick in flight when a rebuild starts probes the *old* container and
					// reports it accessible, which would mount the iframe against the replacement too early.
					const inst = instances.find((i) => i.id === msg.data.id);
					if (msg.data.health.codeServerAccessible && inst?.status === 'running')
						everReady.add(msg.data.id);
					return;
				}
				if (msg.type !== 'instances') return;
				const next = msg.data;
				// Re-arm the gate: a replaced container must prove code-server is up again.
				const live = new Set(next.filter((i) => i.status === 'running').map((i) => i.id));
				for (const id of [...everReady]) if (!live.has(id)) everReady.delete(id);
				for (const id of [...forced]) if (!live.has(id)) forced.delete(id);
				for (const id of [...loadedFrames]) if (!live.has(id)) loadedFrames.delete(id);
				for (const id of [...frameSrc.keys()]) if (!live.has(id)) frameSrc.delete(id);
				for (const id of [...mintFailed]) if (!live.has(id)) mintFailed.delete(id);
				for (const id of [...stopping]) if (!live.has(id)) stopping.delete(id);
				const nextAttention: Record<string, 'done' | 'waiting' | null> = {};
				for (const inst of next) nextAttention[inst.id] = inst.attention;
				if (primed) {
					for (const id in nextAttention) {
						const state = nextAttention[id];
						if (state && state !== attention[id]) {
							if (id === active) {
								console.log(
									`[chime] attention id=${id} state=${state} — skipped (tab is active/focused)`
								);
							} else {
								console.log(`[chime] attention id=${id} state=${state} → playChime`);
								playChime(state);
							}
						}
					}
				} else {
					console.log('[chime] first frame after (re)connect — baselining, no chimes');
				}
				primed = true;
				instances = next;
				attention = nextAttention;
				loaded = true;
			},
			() => {
				primed = false;
			}
		);
	});

	// Gated on document visibility, or a background browser tab would wipe the
	// signal out from under the dashboard card.
	$effect(() => {
		if (!active || !attention[active]) return;
		const dismiss = () => {
			if (document.visibilityState === 'visible') {
				void apiPost(`/api/instances/${active}/attention/clear`).catch(() => {
					/* best-effort — the next visibility change retries */
				});
			}
		};
		dismiss();
		document.addEventListener('visibilitychange', dismiss);
		return () => document.removeEventListener('visibilitychange', dismiss);
	});
</script>

<div class="app" class:ide={onIde}>
	{#if onIde}
		<IdeBar
			{running}
			{active}
			{attention}
			{editingId}
			bind:editingName
			stopping={[...stopping]}
			onreload={activeInstance && activeInstance.mode !== 'terminal' && mountable(active)
				? reloadActive
				: undefined}
			onselect={(id) => navigate(`/ide/${id}`)}
			onstop={stopTab}
			ondropfiles={livePreflight.uploadEnabled
				? (id, files) => void handleUpload(id, files)
				: undefined}
			onstartrename={startRename}
			oncommitrename={commitRename}
			oncancelrename={cancelRename}
		/>
	{:else}
		<DashboardView
			preflight={livePreflight}
			{instances}
			{loaded}
			pet={livePet}
			filter={liveFilter}
			onFilter={setFilter}
		/>
	{/if}

	<!-- Always mounted, only hidden, so the iframes survive navigation. -->
	<div class="panes" class:hidden={!onIde}>
		{#each running as inst (inst.id)}
			{#if visited.has(inst.id)}
				<div
					class="pane"
					class:active={inst.id === active}
					role="region"
					aria-labelledby="tab-{inst.id}"
				>
					{#if mountable(inst.id)}
						{#if inst.mode === 'terminal'}
							<TerminalSplit
								id={inst.id}
								active={inst.id === active}
								initialOpen={inst.terminal_split === 1}
							/>
						{:else if frameSrc.has(inst.id)}
							<!-- code-server answers a terminal's OSC 52 through the Clipboard API, which
							     Permissions Policy gates per-frame, and focuses its own editor on load,
							     which a cross-origin frame may only do when granted. The sandbox keeps the
							     frame's own origin but takes away navigating this shell. -->
							{#key frameSrc.get(inst.id)}
								<iframe
									bind:this={frames[inst.id]}
									src={frameSrc.get(inst.id)}
									title={inst.name}
									allow="clipboard-read; clipboard-write; focus-without-user-activation"
									sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock"
									onload={() => loadedFrames.add(inst.id)}
								></iframe>
							{/key}
						{/if}
					{/if}
					<!-- Two distinct waits: the health probe is unbounded and gets the override, the
					     iframe's own `load` is bounded and gets a plain loader. The terminal has no
					     `load` event, so once it's mountable its own "connecting…" covers the gap. -->
					{#if !mountable(inst.id)}
						<IdeLoader
							mode={inst.mode}
							stalledAfterMs={STALLED_AFTER_MS}
							onoverride={() => forced.add(inst.id)}
						/>
					{:else if inst.mode !== 'terminal' && !loadedFrames.has(inst.id)}
						<IdeLoader />
					{/if}
					{#if dropping && inst.id === active && inst.mode === 'terminal'}
						<DropZone ondrop={onDrop} />
					{/if}
				</div>
			{/if}
		{/each}
		{#if onIde && running.length === 0}
			<div class="empty">No running instances.</div>
		{/if}
	</div>
</div>

<!-- Hoisted out of DashboardView so IDE-route toasts have somewhere to render too. -->
<Toaster toastOptions={TOAST_OPTIONS} />

<style>
	/* The IDE route fills the viewport; the dashboard stays in normal scrolling flow. */
	.app.ide {
		display: flex;
		flex-direction: column;
		height: 100vh;
	}
	.panes {
		position: relative;
		flex: 1;
		min-height: 0;
	}
	.panes.hidden {
		display: none;
	}
	.pane {
		position: absolute;
		inset: 0;
	}
	.pane:not(.active) {
		display: none;
	}
	iframe {
		width: 100%;
		height: 100%;
		border: 0;
		display: block;
		/* An embedded document takes its prefers-color-scheme from the embedder, so without this
		   Codebay's own light theme makes code-server's startup theme resolve light. */
		color-scheme: dark;
	}
	.empty {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--ink-faint);
		font-family: var(--font-mono);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		font-size: 13px;
	}
</style>
