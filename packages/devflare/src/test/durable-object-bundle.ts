// =============================================================================
// Referenced-worker bundling — Bun detection, the shared cache, Durable Objects
// =============================================================================
// resolve-service-bindings builds a referenced worker's scripts with Bun.build;
// this module holds what both of its bundlers share and the Durable Object
// host bundler, so that file stays within the source-size ceiling.
// =============================================================================

import { dirname, join } from 'node:path'

// -----------------------------------------------------------------------------
// Bun Runtime Detection
// -----------------------------------------------------------------------------

/** Bun, when this process runs under it; bundling a worker needs it. */
export function getBunRuntime():
	| {
			build: (options: {
				entrypoints: string[]
				target: string
				format: string
				minify: boolean
				external?: string[]
			}) => Promise<{
				success: boolean
				logs: string[]
				outputs: Array<{ text: () => Promise<string> }>
			}>
	  }
	| undefined {
	const g = globalThis as { Bun?: unknown }
	if (typeof g.Bun === 'object' && g.Bun !== null) {
		return g.Bun as ReturnType<typeof getBunRuntime>
	}
	return undefined
}

// -----------------------------------------------------------------------------
// Bundle Cache
// -----------------------------------------------------------------------------

/**
 * Cache for bundled worker scripts to avoid re-bundling in repeated test runs.
 * Key: entryPath + entrypoint, Value: bundled script code
 */
export const bundleCache = new Map<string, string>()

/**
 * Clear the bundle cache (useful between test suites)
 */
export function clearBundleCache(): void {
	bundleCache.clear()
}

/** A Durable Object class to host, and the module it comes from. */
export interface DurableObjectClassToBundle {
	bindingName: string
	className: string
	scriptPath: string
}

/**
 * Bundle the Durable Object classes a referenced worker hosts into one module
 * worker for Miniflare, re-exporting each class (native RPC, no wrappers).
 *
 * Side effects: writes and then removes a temporary entry under the first
 * class's `.devflare/` directory; caches the result in {@link bundleCache}.
 *
 * @param doClasses - The classes, each with the module it comes from.
 * @param workerName - The hosting worker's name, for the entry file and messages.
 * @param entrypointExports - `WorkerEntrypoint` classes to export beside them,
 *   so a container's outbound intercepts can target `ctx.exports.<Name>`.
 * @returns The bundled script, or `null` (with a warning) when it cannot be built.
 */
export async function bundleDOClasses(
	doClasses: DurableObjectClassToBundle[],
	workerName: string,
	entrypointExports: Array<{ name: string; scriptPath: string }> = []
): Promise<string | null> {
	const cacheKey = `do:${[
		...doClasses.map((d) => `${d.scriptPath}::${d.className}`),
		...entrypointExports.map((e) => `${e.scriptPath}::${e.name}`)
	].join('|')}`
	const cached = bundleCache.get(cacheKey)
	if (cached) return cached

	const bun = getBunRuntime()
	if (!bun) {
		console.warn(
			`[devflare] Cannot bundle Durable Object worker "${workerName}" — the Bun runtime is required to bundle DO classes, ` +
				'but this process is not running under Bun. The Durable Object binding will be left unresolved. ' +
				'Run your tests with `bun test` (or the devflare test runner) to enable cross-worker Durable Objects.'
		)
		return null
	}

	try {
		const { writeFileSync, mkdirSync, unlinkSync } = await import('node:fs')

		// Build imports and exports for DO classes
		// A container-backed class's module also exports the WorkerEntrypoint its
		// outbound intercepts target through ctx.exports.
		const exported = [
			...doClasses.map((d) => ({ name: d.className, scriptPath: d.scriptPath })),
			...entrypointExports
		]
		const imports = exported
			.map((e) => `import { ${e.name} } from '${e.scriptPath.replace(/\\/g, '/')}'`)
			.join('\n')

		const exports = exported.map((e) => e.name).join(', ')

		// Build the final script - no wrappers, native RPC via DurableObject base class
		const entryCode = `
${imports}

// Re-export DO classes for Miniflare binding
export { ${exports} }

// Default export with fetch handler
export default {
	async fetch(request, env) {
		return new Response('DO Worker: ${workerName}')
	}
}
`

		// Write and bundle
		const tempDir = join(dirname(doClasses[0].scriptPath), '.devflare')
		mkdirSync(tempDir, { recursive: true })
		const entryPath = join(tempDir, `__do_entry_${workerName}.ts`)
		writeFileSync(entryPath, entryCode)

		try {
			const result = await bun.build({
				entrypoints: [entryPath],
				target: 'browser',
				format: 'esm',
				minify: false,
				external: ['cloudflare:workers', 'cloudflare:*']
			})

			if (!result.success) {
				console.warn(
					`[devflare] Failed to bundle DO worker "${workerName}": ${result.logs.join('\n')}`
				)
				return null
			}

			const bundledCode = await result.outputs[0].text()
			bundleCache.set(cacheKey, bundledCode)
			return bundledCode
		} finally {
			try {
				unlinkSync(entryPath)
			} catch {
				/* ignore */
			}
		}
	} catch (error) {
		console.warn(`[devflare] Error bundling DO worker "${workerName}":`, error)
		return null
	}
}
