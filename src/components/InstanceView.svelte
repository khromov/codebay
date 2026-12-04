<script lang="ts">
	import type { Instance, InstanceHealth } from '../types.ts';
	import { openEditorWindow } from '../lib/surface.ts';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
	import HealthBox from './HealthBox.svelte';
	import AgentLogBox from './AgentLogBox.svelte';
	import StatusBadge from './StatusBadge.svelte';
	import Skeleton from './Skeleton.svelte';
	import DropZone from './DropZone.svelte';
	import { forwardedPortUrl } from '../lib/links.ts';
	import { liveSocket, liveStream } from '../live.ts';
	import { apiPost, apiDelete } from '../api.ts';
	import { enhance } from 'mochi-framework';
	import type { MochiEnhanceOptions } from 'mochi-framework';
	import { onBackLinkClick, installPopupBackTrap } from '../lib/popup-nav.ts';
	import { syncTheme } from '../theme.ts';
	import { tick } from 'svelte';
	import toast, { Toaster } from 'svelte-french-toast';
	import { TOAST_OPTIONS } from '../toast.ts';
	import { filesFrom, uploadFile } from '../lib/upload.ts';

	let {
		id,
		injectionChecks = 0,
		uploadEnabled = false
	}: { id: string; injectionChecks?: number; uploadEnabled?: boolean } = $props();

	// DB-backed, so it initializes from the prop; the stream keeps it current across a Settings change.
	// svelte-ignore state_referenced_locally
	let uploadArmed = $state(uploadEnabled);

	let instance = $state<Instance | null>(null);
	let health = $state<InstanceHealth | null>(null);
	let lastFetchedAt = $state<number | null>(null);
	let logs = $state('');
	// Every `run` frame bumps this; AgentLogBox refetches on the change, so a live run's steps
	// stream in without a second WebSocket.
	let runBump = $state(0);
	let logEl = $state<HTMLDivElement | null>(null);
	let following = $state(true);

	// tick() lets the <pre> text node grow before we measure, so we reach the true bottom.
	async function scrollToBottom() {
		await tick();
		logEl?.scrollTo(0, logEl.scrollHeight);
	}

	// Pin to the newest output whenever logs grow — but only while following.
	$effect(() => {
		if (!following || logs.length === 0) return; // reading logs.length tracks appended chunks
		scrollToBottom();
	});

	// Following is deliberately sticky: only this button changes it. Inferring it from
	// scroll events misfired constantly, since streaming chunks and reflow above the log
	// both move scrollTop without the user touching anything.
	function toggleFollow() {
		following = !following;
		if (following) scrollToBottom();
	}

	$effect(() => installPopupBackTrap());

	// Reset on every connect, because the server replays its whole buffer each time.
	$effect(() =>
		liveSocket(
			`/api/instances/${id}/logs`,
			(chunk) => (logs += chunk),
			() => (logs = '')
		)
	);

	$effect(() =>
		liveStream((msg) => {
			if (msg.type === 'instances') {
				const found = msg.data.find((i) => i.id === id);
				if (found) instance = found;
			} else if (msg.type === 'health' && msg.data.id === id) {
				health = msg.data.health;
				lastFetchedAt = Date.now();
			} else if (msg.type === 'run' && msg.data.instance_id === id) {
				runBump += 1;
			} else if (msg.type === 'theme') {
				syncTheme(msg.data.value);
			} else if (msg.type === 'upload-enabled') {
				uploadArmed = msg.data.enabled;
			}
		})
	);

	// The shell is the no-JS fallback; with JS, an IDE opens on its own origin, full-window.
	function openStandalone(e: MouseEvent) {
		if (!instance || instance.mode === 'terminal') return;
		if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		openEditorWindow(instance.id, (err) => toast.error(err.message));
	}

	let newPort = $state('');
	let portError = $state<string | null>(null);
	// Set when the forward set changes this session; cleared once a rebuild applies it.
	let pendingRebuild = $state(false);
	const forwards = $derived(instance?.forwarded_ports ?? []);
	const building = $derived(instance?.status === 'creating');

	async function portAction(run: () => Promise<unknown>): Promise<boolean> {
		portError = null;
		try {
			await run();
			return true;
		} catch (err) {
			portError = (err as Error).message;
			return false;
		}
	}

	async function addPort(e: Event) {
		e.preventDefault();
		const port = Number.parseInt(newPort, 10);
		// Mirror the server's range check so an obviously-bad port is rejected without a round-trip.
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			portError = 'Enter a port number between 1 and 65535';
			return;
		}
		const ok = await portAction(() => apiPost(`/api/instances/${id}/ports`, { port }));
		if (ok) {
			newPort = '';
			pendingRebuild = true;
		}
	}

	async function removePort(port: number) {
		const ok = await portAction(() => apiDelete(`/api/instances/${id}/ports/${port}`));
		if (ok) pendingRebuild = true;
	}

	async function restart() {
		const ok = await portAction(() => apiPost(`/api/instances/${id}/rebuild`));
		if (ok) pendingRebuild = false;
	}

	let restartError = $state<string | null>(null);
	// Covers the click until the instance reaches `creating`, where `building` takes over.
	let restarting = $state(false);

	const restartOpts: MochiEnhanceOptions<Record<string, never>, { error: string }> = {
		onPending: (v) => (restarting = v),
		submit: () => {
			restartError = null;
			return ({ result }) => {
				if (result.type === 'failure') {
					restartError = result.data?.error ?? 'Restart failed';
				} else if (result.type === 'error') {
					restartError = 'Network error. Try again.';
				}
			};
		}
	};

	let copied = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	async function copyLogs() {
		await navigator.clipboard.writeText(logs);
		copied = true;
		clearTimeout(copyTimer);
		copyTimer = setTimeout(() => (copied = false), 2000);
	}

	// Sequential, so the toast order matches the drop order.
	async function handleUpload(files: File[]) {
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

	function onDragEnter(e: DragEvent) {
		if (!uploadArmed || !e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		dropping = true;
	}

	function onDragOver(e: DragEvent) {
		if (dropping) e.preventDefault();
	}

	function onDragLeave(e: DragEvent) {
		if (e.relatedTarget === null) dropping = false;
	}

	function onDrop(e: DragEvent) {
		if (!dropping) return;
		e.preventDefault();
		dropping = false;
		if (uploadArmed) void handleUpload(filesFrom(e.dataTransfer));
	}

	// Only claims pastes that carry files, so text pasted into the page's inputs is untouched.
	function onPaste(e: ClipboardEvent) {
		if (!uploadArmed) return;
		const files = filesFrom(e.clipboardData);
		if (!files.length) return;
		e.preventDefault();
		void handleUpload(files);
	}
</script>

<svelte:window onpaste={onPaste} />
<!-- Instance renders outside AppShell, which hosts the app-wide Toaster. -->
<Toaster toastOptions={TOAST_OPTIONS} />

<header class="topbar">
	<a class="back" href="/" onclick={onBackLinkClick}><ArrowLeft size={15} /> All instances</a>
	<div class="title">
		<span class="name">{instance?.name ?? 'Instance'}</span>
		{#if instance}
			<StatusBadge status={instance.status} />
		{:else}
			<Skeleton variant="pill" />
		{/if}
	</div>
	{#if instance?.status === 'running'}
		<form method="POST" action="?/restart" {@attach enhance(restartOpts)}>
			<button class="restart" type="submit" disabled={restarting || building}>
				{restarting || building ? 'Restarting…' : 'Restart container'}
			</button>
		</form>
		<a
			class="open"
			href="/ide/{instance.id}"
			target="_blank"
			rel="noopener"
			onclick={openStandalone}
		>
			Open in new tab <ArrowUpRight size={15} />
		</a>
	{/if}
</header>
{#if restartError}<p class="restart-err">{restartError}</p>{/if}

<main
	class="stage"
	ondragenter={onDragEnter}
	ondragover={onDragOver}
	ondragleave={onDragLeave}
	ondrop={onDrop}
>
	{#if dropping}
		<DropZone />
	{/if}
	<div class="meta">
		<span class="k">Source</span>
		{#if instance}<code>{instance.source_path}</code>{:else}<Skeleton variant="wide" />{/if}

		<span class="k">Image</span>
		{#if instance}
			{#if instance.image_source === 'local'}
				<code>local (project devcontainer.json)</code>
			{:else if instance.image_source}
				<code>{instance.image_source}</code>
			{:else}
				<code class="muted">—</code>
			{/if}
		{:else}
			<Skeleton variant="wide" />
		{/if}
	</div>

	<div class="healthslot">
		<!-- Treat "instance not yet loaded from the stream" as active so the health
         panel shows the full skeleton (all expected rows) while loading, rather
         than the inactive 2-row fallback. Only a loaded, non-running instance is
         genuinely inactive. -->
		<HealthBox
			{health}
			{lastFetchedAt}
			{injectionChecks}
			active={!instance || instance.status === 'running'}
			mode={instance?.mode ?? 'ide'}
		/>
	</div>

	<section class="ports panel">
		<div class="ports-bar panel-bar">
			<span>Forwarded ports</span>
			{#if pendingRebuild}
				<button class="rebuild" onclick={restart} disabled={building}>
					{building ? 'Restarting…' : 'Restart to apply'}
				</button>
			{/if}
		</div>
		<div class="ports-body">
			{#if forwards.length}
				<ul class="port-list">
					{#each forwards as f (f.container_port)}
						<li>
							<span class="cp">:{f.container_port}</span>
							<span class="arr">→</span>
							<a href={forwardedPortUrl(f.host_port)} target="_blank" rel="noopener">
								{forwardedPortUrl(f.host_port).replace('http://', '')}
								<ArrowUpRight size={12} />
							</a>
							<button class="rm" title="Remove" onclick={() => removePort(f.container_port)}>
								×
							</button>
						</li>
					{/each}
				</ul>
			{:else}
				<p class="empty">No ports forwarded yet.</p>
			{/if}

			<form class="add" onsubmit={addPort}>
				<input
					type="number"
					min="1"
					max="65535"
					placeholder="container port (e.g. 3000)"
					bind:value={newPort}
					spellcheck="false"
				/>
				<button type="submit">Add</button>
			</form>

			{#if portError}<p class="port-err">{portError}</p>{/if}
			{#if pendingRebuild}
				<p class="hint pending">
					Port changes apply when you <strong>Restart</strong> (recreates the container).
				</p>
			{/if}
			<p class="hint">
				Your app must bind to <code>0.0.0.0</code> inside the container to be reachable.
			</p>
		</div>
	</section>

	<AgentLogBox {id} bump={runBump} />

	<div class="logwrap panel">
		<div class="log-bar panel-bar">
			<span>Boot log</span>
			<div class="log-actions">
				<button
					class="copy"
					class:active={following}
					aria-pressed={following}
					title={following ? 'Following — click to pause' : 'Paused — click to follow new output'}
					onclick={toggleFollow}
				>
					{#if following}<span class="dot"></span>{/if}
					{following ? 'Following' : 'Follow log'}
				</button>
				<button class="copy" onclick={copyLogs} disabled={!logs}>
					{copied ? 'Copied!' : 'Copy logs'}
				</button>
			</div>
		</div>
		<div class="logs" bind:this={logEl}>
			<pre>{logs || 'Waiting for output…'}<span class="caret"></span></pre>
		</div>
		{#if instance?.status === 'error' && instance.error}
			<div class="err">{instance.error}</div>
		{/if}
	</div>
</main>

<style>
	.topbar {
		display: flex;
		align-items: center;
		gap: 18px;
		padding: 16px 24px;
		border-bottom: 1px solid var(--rule);
	}
	.back {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-family: var(--font-mono);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--ink-soft);
		text-decoration: none;
		font-size: 12px;
	}
	.back:hover {
		color: var(--ink);
	}
	.title {
		display: flex;
		align-items: center;
		gap: 12px;
		flex: 1;
	}
	.name {
		font-family: var(--font-display);
		font-weight: 700;
		font-size: 20px;
		text-transform: uppercase;
		letter-spacing: 0.03em;
	}
	.open {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--ink);
		text-decoration: none;
		border: 1px solid var(--edge);
		padding: 7px 12px;
	}
	.open:hover {
		background: var(--fill);
		border-color: var(--fill);
		color: var(--fill-ink);
	}
	.restart {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--ink);
		background: var(--bg);
		border: 1px solid var(--edge);
		padding: 7px 12px;
		cursor: pointer;
	}
	.restart:hover:not(:disabled) {
		background: var(--fill);
		border-color: var(--fill);
		color: var(--fill-ink);
	}
	.restart:disabled {
		opacity: var(--dim-panel);
		cursor: not-allowed;
	}
	.restart-err {
		margin: 0;
		padding: 8px 24px 0;
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--danger);
	}
	.stage {
		position: relative;
		max-width: 1200px;
		margin: 0 auto;
		padding: 20px 24px 40px;
	}
	.meta {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: 6px 14px;
		align-items: center;
		margin-bottom: 18px;
	}
	.meta .k {
		font-family: var(--font-display);
		font-weight: 700;
		font-size: 12px;
		letter-spacing: 0.14em;
		text-transform: uppercase;
		color: var(--ink-faint);
	}
	.meta code {
		font-family: var(--font-mono);
		font-size: 13px;
		color: var(--ink-soft);
	}
	.meta code.muted {
		color: var(--ink-faint);
	}
	.healthslot {
		margin-bottom: 18px;
	}
	.ports {
		margin-bottom: 18px;
	}
	.ports-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.rebuild {
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		padding: 4px 9px;
		background: var(--fill-ink);
		color: var(--fill);
		border: 1px solid var(--fill-ink);
		cursor: pointer;
	}
	.rebuild:hover:not(:disabled) {
		background: transparent;
		color: var(--fill-ink);
	}
	.rebuild:disabled {
		opacity: var(--dim-panel);
		cursor: not-allowed;
	}
	.ports-body {
		padding: 12px 14px 14px;
		background: var(--bg-card);
	}
	.port-list {
		list-style: none;
		margin: 0 0 12px;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.port-list li {
		display: flex;
		align-items: center;
		gap: 8px;
		font-family: var(--font-mono);
		font-size: 13px;
	}
	.port-list .cp {
		font-weight: 600;
		color: var(--ink);
	}
	.port-list .arr {
		color: var(--ink-faint);
	}
	.port-list a {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--ink);
		text-decoration: none;
		border-bottom: 1px solid var(--ink-faint);
	}
	.port-list a:hover {
		border-bottom-color: var(--ink);
	}
	.rm {
		margin-left: auto;
		width: 20px;
		height: 20px;
		line-height: 1;
		font-size: 15px;
		border: 1px solid var(--ink-faint);
		background: transparent;
		color: var(--ink-soft);
		cursor: pointer;
	}
	.rm:hover {
		border-color: var(--danger);
		color: var(--danger);
	}
	.empty {
		margin: 0 0 12px;
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--ink-faint);
	}
	.add {
		display: flex;
		gap: 8px;
	}
	.add input {
		flex: 1;
		min-width: 0;
		font-family: var(--font-mono);
		font-size: 13px;
		padding: 6px 9px;
		border: 1px solid var(--ink);
		background: var(--bg);
		color: var(--ink);
		outline: none;
	}
	.add button {
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 12px;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		padding: 6px 14px;
		border: 1px solid var(--edge);
		background: var(--bg-card);
		color: var(--ink);
		cursor: pointer;
	}
	.add button:hover {
		background: var(--fill);
		border-color: var(--fill);
		color: var(--fill-ink);
	}
	.port-err {
		margin: 10px 0 0;
		font-family: var(--font-mono);
		font-size: 12px;
		color: var(--danger);
	}
	.hint {
		margin: 10px 0 0;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-faint);
	}
	.hint.pending {
		color: var(--ink-soft);
	}
	.hint code {
		color: var(--ink);
	}
	.logwrap {
		overflow: hidden;
	}
	.log-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.log-actions {
		display: flex;
		gap: 6px;
		align-items: center;
	}
	.copy {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 10px;
		text-transform: uppercase;
		letter-spacing: 0.08em;
		padding: 4px 9px;
		background: var(--fill-ink);
		color: var(--fill);
		border: 1px solid var(--fill-ink);
		cursor: pointer;
	}
	.copy:hover:not(:disabled) {
		background: transparent;
		color: var(--fill-ink);
	}
	.copy.active {
		background: transparent;
		color: var(--fill-ink);
	}
	/* The dot, not the inverted fill, is what separates "following" from a mere hover. */
	.dot {
		flex: none;
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--live-dot);
	}
	.copy:disabled {
		opacity: var(--dim-panel);
		cursor: not-allowed;
	}
	.logs {
		position: relative;
		background:
			repeating-linear-gradient(0deg, var(--screen-line) 0 1px, transparent 1px 3px),
			var(--screen-bg);
		color: var(--screen-ink);
		padding: 14px;
		height: calc(100vh - 320px);
		min-height: 360px;
		overflow: auto;
		/* Scroll anchoring would shift scrollTop as the <pre> grows; a paused log must stay put. */
		overflow-anchor: none;
	}
	.logs pre {
		margin: 0;
		font-family: var(--font-mono);
		font-size: 12.5px;
		line-height: 1.5;
		white-space: pre-wrap;
		word-break: break-word;
	}
	/* Duplicated from StatusBadge because Svelte scopes `@keyframes` per component,
	   so a keyframe defined elsewhere never resolves here. */
	@keyframes lcd-blink {
		50% {
			background: transparent;
		}
	}
	.caret {
		display: inline-block;
		width: 0.6em;
		height: 1.05em;
		margin-left: 2px;
		background: var(--screen-ink);
		vertical-align: text-bottom;
		animation: lcd-blink 1.05s steps(1) infinite;
	}
	.err {
		padding: 12px 14px;
		background: var(--bg-card);
		color: var(--ink);
		border-top: 2px solid var(--ink);
		font-family: var(--font-mono);
		font-size: 13px;
	}
</style>
