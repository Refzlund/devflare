// =============================================================================
// Dev Server — explicit state container
// =============================================================================
// Lifts the closure-scoped mutables that previously lived inside
// `createDevServer()` into an explicit `DevServerState` object, plus a
// matching `disposeDevServerState()` that mirrors the `stop()` shutdown
// ordering. Holding this state out-of-line gives `createDevServer()` a real
// boundary between "what's running" (state) and "how to drive it" (hooks).
// =============================================================================

import type { Miniflare as MiniflareType } from 'miniflare'
import { isIgnorableMiniflareDisposeError } from '../bridge/miniflare'
import type { BrowserShim } from '../browser-shim'
import type { DOBundleResult, DOBundler } from '../bundler'
import type { DevflareConfig } from '../config'
import type { OutboundEmailService } from '../email/host-service'
import type { InboundEmailPoller } from '../email/inbound-poller'
import type { ResolvedEmailRuntime } from '../email/runtime-config'
import type { PreparedLocalDurableObjectContainers } from '../test/durable-object-containers'
import type { resolveServiceBindings } from '../test/resolve-service-bindings'
import { clearEmailDeliverySink } from '../utils/email-delivery'
import { clearLocalSendEmailBindings } from '../utils/send-email'
import type { RouteDiscoveryResult } from '../worker-entry/routes'
import type { RuntimeStatusService } from './runtime-status-service'
import { stopSpawnedProcessTree } from './vite-utils'
import type { WorkerSurfacePaths } from './worker-surface-paths'

/**
 * All mutable handles owned by a single `createDevServer()` call.
 *
 * Anything that the orchestration layer (`start`/`stop`/watcher hooks) needs
 * to reach across closures lives here. Pure helpers (e.g. config loaders,
 * watcher diff, Miniflare config builders) keep taking explicit arguments
 * instead of reading this object directly.
 */
export interface DevServerState {
	enableVite: boolean
	miniflare: MiniflareType | null
	doBundler: DOBundler | null
	workerSourceWatcher: import('chokidar').FSWatcher | null
	workerWatchTargets: string[]
	viteProcess: import('node:child_process').ChildProcess | null
	config: DevflareConfig | null
	serviceBindingResolution: Awaited<ReturnType<typeof resolveServiceBindings>> | null
	/** Prepared `durable_object` containers, rebuilt each time the config loads. */
	localContainers: PreparedLocalDurableObjectContainers | null
	browserShim: BrowserShim | null
	browserShimPort: number
	mainWorkerSurfacePaths: WorkerSurfacePaths
	resolvedWorkerConfigPath: string | null
	mainWorkerScriptPath: string | null
	bundledMainWorkerScriptPath: string | null
	workflowEntrypointScript: string
	currentDoResult: DOBundleResult | null
	mainWorkerRoutes: RouteDiscoveryResult | null
	generatedViteConfigPath: string | null
	/** Settled email behaviour for this run; re-resolved on each config reload. */
	emailRuntime: ResolvedEmailRuntime | null
	/** Loopback listener the composed worker posts outbound mail to. */
	outboundEmailService: OutboundEmailService | null
	/** IMAP poller feeding a real mailbox into `src/email.ts`, when enabled. */
	inboundEmailPoller: InboundEmailPoller | null
	/** Loopback listener telling the app process what the local runtime is doing. */
	runtimeStatusService: RuntimeStatusService | null
}

/**
 * Build a fresh `DevServerState` with all handles in their not-yet-started
 * positions. `enableVite` is the user's request — `start()` may downgrade it
 * later via `resolveViteIntegration`.
 */
export function createDevServerState(initial: {
	enableVite: boolean
	browserShimPort?: number
}): DevServerState {
	return {
		enableVite: initial.enableVite,
		miniflare: null,
		doBundler: null,
		workerSourceWatcher: null,
		workerWatchTargets: [],
		viteProcess: null,
		config: null,
		serviceBindingResolution: null,
		localContainers: null,
		browserShim: null,
		browserShimPort: initial.browserShimPort ?? 8788,
		mainWorkerSurfacePaths: {
			fetch: null,
			queue: null,
			scheduled: null,
			email: null,
			tail: null
		},
		resolvedWorkerConfigPath: null,
		mainWorkerScriptPath: null,
		bundledMainWorkerScriptPath: null,
		workflowEntrypointScript: '',
		currentDoResult: null,
		mainWorkerRoutes: null,
		generatedViteConfigPath: null,
		emailRuntime: null,
		outboundEmailService: null,
		inboundEmailPoller: null,
		runtimeStatusService: null
	}
}

/**
 * Tear down everything in `state` in the same order the legacy `stop()`
 * function used. After this returns, every handle on `state` is `null` again
 * and the local sendEmail bindings have been cleared.
 *
 * Order is important and intentionally mirrors the production sequence:
 * 1. DO bundler (stop rebuilds before Miniflare goes away)
 * 2. Worker source watcher (stop FS callbacks before Miniflare disposal)
 * 3. Miniflare itself
 * 4. Vite child process (after Miniflare so requests cannot race shutdown)
 * 5. Runtime status listener (after Vite: it exists to answer that process, and
 *    a request still in flight should read `stopping` rather than nothing at all)
 * 6. Browser shim
 * 7. Inbound email poller (stop reading a mailbox before the runtime it feeds)
 * 8. Outbound email service
 * 9. Local sendEmail registry + delivery sink reset
 */
export async function disposeDevServerState(state: DevServerState): Promise<void> {
	if (state.doBundler) {
		await state.doBundler.close()
		state.doBundler = null
	}

	if (state.workerSourceWatcher) {
		await state.workerSourceWatcher.close()
		state.workerSourceWatcher = null
	}

	if (state.miniflare) {
		try {
			await state.miniflare.dispose()
		} catch (error) {
			if (!isIgnorableMiniflareDisposeError(error)) {
				throw error
			}
		}
		state.miniflare = null
	}

	if (state.viteProcess) {
		await stopSpawnedProcessTree(state.viteProcess)
		state.viteProcess = null
	}

	if (state.runtimeStatusService) {
		await state.runtimeStatusService.close()
		state.runtimeStatusService = null
	}

	if (state.browserShim) {
		await state.browserShim.stop()
		state.browserShim = null
	}

	if (state.inboundEmailPoller) {
		await state.inboundEmailPoller.stop()
		state.inboundEmailPoller = null
	}

	if (state.outboundEmailService) {
		await state.outboundEmailService.close()
		state.outboundEmailService = null
	}

	clearLocalSendEmailBindings()
	clearEmailDeliverySink()
	state.emailRuntime = null
}
