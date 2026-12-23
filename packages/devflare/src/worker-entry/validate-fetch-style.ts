// =============================================================================
// Build/dev-time fetch handler style validation
// =============================================================================
// An unmarked 2-argument `fetch` export is ambiguous between Cloudflare
// worker-style `(request, env)` and devflare resolve-style `(event, resolve)`.
// At request time `assertExplicit2ArgStyle` already throws, but that means a
// worker deploys and only fails on its first request.
//
// This module moves that failure EARLIER: it loads the fetch surface module
// devflare already resolved (the same module the dev server / build composes)
// and runs the *identical* `assertExplicit2ArgStyle` check on the resolved
// handler — so the same actionable error fires at dev start / build instead of
// at first request.
//
// Zero false positives by construction:
// - It runs `resolveFetchHandler` (devflare's own resolver) + the same
//   `assertExplicit2ArgStyle` (which inspects devflare's own style markers), so
//   it can only fire for the exact case the runtime check fires for.
// - It is a no-op for 1-arg handlers, 3-arg worker handlers, marked handlers,
//   `sequence(...)` compositions, and `export default { fetch }` worker objects.
// - It never invents a violation from source text: a module that cannot be
//   loaded outside workerd is not refused.
//
// → GOTCHA: a module that cannot be loaded is REPORTED, never skipped silently.
//   This used to `import()` the source file and ignore the error. Node cannot
//   import most of them (a bare Windows path, an extensionless import,
//   `cloudflare:workers`), so there the check never ran, and a worker that
//   fails every request built with "Build complete!".
// =============================================================================

import { dirname, relative } from 'pathe'
import type { DevflareRolldownOptions } from '../config/schema'
import { probeFetchHandlerStyle } from './fetch-style-probe'
import { looksLikeBuildArtifactPath } from './surface-paths'

/**
 * Modules that were accepted or warned about, for callers that ask with `once`.
 * A refused module is not among them, so repairing it is enough.
 */
const settledSurfacePaths = new Set<string>()

/** How the check loads the module and where it reports what it could not check. */
export interface ValidateFetchHandlerStyleOptions {
	/** The app directory. Defaults to the directory of the module itself. */
	cwd?: string
	/** The config's `rolldown.options`, for the aliases and plugins its modules rely on. */
	rolldownOptions?: DevflareRolldownOptions
	/** Receives the warning for a module that could not be checked. Defaults to `console.warn`. */
	onWarning?: (message: string) => void
	/**
	 * Skip a module this process has already accepted or warned about.
	 *
	 * For a dev server, which composes its worker anew on every reload: the check
	 * bundles the module, which can take as long as the reload itself, and a
	 * handler that loses its style during a session still fails its first request
	 * with the same error. A build must always check, since nothing after it does.
	 */
	once?: boolean
}

/**
 * Validate the resolved fetch surface module's calling-convention style.
 *
 * `fetchSurfacePath` is the absolute, on-disk path devflare resolved for the
 * fetch surface (`WorkerSurfacePaths.fetch`). When it is `null` there is no
 * fetch surface to check.
 *
 * Throws the same `[devflare] Ambiguous 2-argument fetch handler …` error as
 * the request-time check when the export is an unmarked 2-arg handler. A module
 * that cannot be loaded outside workerd is reported through `onWarning` instead,
 * and the request-time check remains the backstop.
 */
export async function validateFetchHandlerStyle(
	fetchSurfacePath: string | null,
	options: ValidateFetchHandlerStyleOptions = {}
): Promise<void> {
	if (!fetchSurfacePath) {
		return
	}

	// Framework build outputs are pre-bundled JS that does not exist at this
	// stage and is not devflare source — never inspect them.
	if (looksLikeBuildArtifactPath(fetchSurfacePath)) {
		return
	}

	if (options.once && settledSurfacePaths.has(fetchSurfacePath)) {
		return
	}

	const cwd = options.cwd ?? dirname(fetchSurfacePath)
	const result = await probeFetchHandlerStyle(fetchSurfacePath, {
		cwd,
		rolldownOptions: options.rolldownOptions
	})

	if (result.status === 'checked' && result.violation) {
		throw new Error(result.violation)
	}

	settledSurfacePaths.add(fetchSurfacePath)

	if (result.status === 'unknown') {
		const warn = options.onWarning ?? ((message: string) => console.warn(message))
		warn(uncheckedStyleWarning(relative(cwd, fetchSurfacePath), result.reason))
	}
}

/**
 * The warning for a module whose handler could not be checked.
 *
 * @param file - The module, as the user would name it.
 * @param reason - Why it could not be loaded.
 */
function uncheckedStyleWarning(file: string, reason: string): string {
	return (
		`[devflare] Could not check the fetch handler in ${file}, because devflare could not load it: ${reason}\n` +
		'If the handler takes two arguments, declare its style with ' +
		"`defineFetchHandler(fn, { style: 'worker' })` (for `(request, env) => Response`) or " +
		"`defineFetchHandler(fn, { style: 'resolve' })` (for `(event, resolve) => Response`). " +
		'Undeclared, it builds and then fails every request.'
	)
}
