/*
	──────────────────────────────────────────────
	      Fetch handler style probe
	──────────────────────────────────────────────
	Answers one question about a fetch surface before it is built or served:
	does the runtime's own 2-argument check refuse its handler?

	A handler's arity and style markers exist only once its module has run, so
	the module has to be loaded. Loading the SOURCE file is not an option,
	because which files load depends on the host: Bun takes TypeScript,
	extensionless imports and a bare Windows path, Node takes none of the three,
	and neither knows `cloudflare:workers`. The module is therefore bundled the
	way devflare bundles the worker itself, and the bundle is what gets loaded.

	→ KEY: the bundle runs in a worker thread, never in this process. It is the
	  user's code outside workerd: a rejected promise nobody awaits, a
	  `process.exit()` or a top-level await that never settles must end the
	  probe, not the build.
	→ NOTE: nothing here decides what to do about an answer; that is
	  validate-fetch-style.ts.
*/

import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import { Worker } from 'node:worker_threads'
import type { InputOptions, Plugin as RolldownPlugin } from 'rolldown'
import {
	matchesExternalOption,
	resolveWorkerCompatibleRolldownConfig
} from '../bundler/rolldown-shared'
import { resolveInternalAliasMap } from '../bundler/worker-bundler'
import type { DevflareRolldownOptions } from '../config/schema'
import { generatedDir } from '../utils/generated-dir'

/**
 * How long a loaded module may take to finish evaluating. Workers may not do
 * I/O in global scope, so a module that is still busy after this is stuck; the
 * margin is for a machine under load.
 */
const PROBE_TIMEOUT_MS = 30_000

const PROBE_ENTRY_ID = 'devflare:fetch-style-probe'
const VIRTUAL_ID_PREFIX = '\0devflare-fetch-style-probe:'

/**
 * Stand-ins for the members of Cloudflare's built-in modules that a module may
 * need while it is being evaluated, above all the classes it extends. Every
 * other member is `undefined` (rolldown's `shimMissingExports`).
 */
const CLOUDFLARE_MODULE_SOURCES: Record<string, string> = {
	'cloudflare:workers': `
class ContextAndEnv {
	constructor(ctx, env) {
		this.ctx = ctx
		this.env = env
	}
}
export class DurableObject extends ContextAndEnv {}
export class WorkerEntrypoint extends ContextAndEnv {}
export class WorkflowEntrypoint extends ContextAndEnv {}
export class RpcTarget {}
export class RpcStub {}
export const env = {}
export const exports = {}
export function waitUntil() {}
`,
	'cloudflare:workflows': 'export class NonRetryableError extends Error {}',
	'cloudflare:email': 'export class EmailMessage {}'
}

/** What the probe found out about one fetch surface. */
export type FetchStyleProbeResult =
	/** The module loaded. `violation` is the runtime's own error text, or `null` when it accepts. */
	| { status: 'checked'; violation: string | null }
	/** The module could not be loaded outside workerd, so nothing is known about its handler. */
	| { status: 'unknown'; reason: string }

/** What a probe needs to bundle a surface the way the worker is bundled. */
export interface FetchStyleProbeOptions {
	/** The app directory; the temporary bundle goes in its generated-state directory. */
	cwd: string
	/** The config's own `rolldown.options`, for the aliases and plugins its modules rely on. */
	rolldownOptions?: DevflareRolldownOptions
}

/**
 * @description Loads a fetch surface module and runs the runtime's 2-argument
 * check on its handler. The answer does not depend on the host running devflare.
 * Side effect: writes a temporary bundle and removes it again.
 * @param fetchSurfacePath - absolute path of the module
 * @param options - how to bundle it
 * @returns the check's result; a module that cannot be bundled or evaluated is
 *   `unknown`, never an error
 */
export async function probeFetchHandlerStyle(
	fetchSurfacePath: string,
	options: FetchStyleProbeOptions
): Promise<FetchStyleProbeResult> {
	const fs = await import('node:fs/promises')
	// `.mjs`, because the app's package.json may say its `.js` files are CommonJS.
	const bundlePath = generatedDir(
		options.cwd,
		'worker-entrypoints',
		`fetch-style-probe-${randomUUID()}.mjs`
	)

	try {
		await writeProbeBundle(fetchSurfacePath, bundlePath, options)
		return await runProbeBundle(bundlePath)
	} catch (error) {
		return { status: 'unknown', reason: describeError(error) }
	} finally {
		await fs.rm(bundlePath, { force: true })
	}
}

/**
 * @description Bundles the surface module together with the check that is run on it.
 * @param fetchSurfacePath - absolute path of the module
 * @param bundlePath - absolute path to write to
 * @param options - how to bundle it
 * @throws when the module, or anything it imports, cannot be bundled
 */
async function writeProbeBundle(
	fetchSurfacePath: string,
	bundlePath: string,
	options: FetchStyleProbeOptions
): Promise<void> {
	const fs = await import('node:fs/promises')
	const bundleDir = generatedDir(options.cwd, 'worker-entrypoints')
	await fs.mkdir(bundleDir, { recursive: true })

	const { inputOptions } = resolveWorkerCompatibleRolldownConfig({
		cwd: options.cwd,
		inputFile: PROBE_ENTRY_ID,
		outFile: bundlePath,
		alias: await resolveInternalAliasMap(bundleDir),
		platform: 'browser',
		rolldownOptions: options.rolldownOptions,
		defaultTsconfigMode: 'if-present'
	})

	const { rolldown } = await import('rolldown')
	const bundle = await rolldown({
		...inputOptions,
		external: bundlingCloudflareModules(inputOptions.external),
		plugins: [createProbePlugin(fetchSurfacePath), inputOptions.plugins],
		shimMissingExports: true,
		// The worker's own bundle reports what is worth reporting.
		logLevel: 'silent'
	})

	try {
		await bundle.write({ file: bundlePath, format: 'esm', codeSplitting: false })
	} finally {
		await bundle.close()
	}
}

/**
 * @description The worker's `external` option, minus Cloudflare's built-in
 * modules: only workerd has those, so the probe bundles stand-ins.
 * @param external - the option the worker is bundled with
 * @returns the option to bundle the probe with
 */
function bundlingCloudflareModules(external: InputOptions['external']): InputOptions['external'] {
	return (id, parentId, isResolved) =>
		!id.startsWith('cloudflare:') && matchesExternalOption(external, id, parentId, isResolved)
}

/**
 * @description Serves the probe's entry and the stand-ins for `cloudflare:*`.
 * @param fetchSurfacePath - absolute path of the module under test
 * @returns the rolldown plugin
 */
function createProbePlugin(fetchSurfacePath: string): RolldownPlugin {
	return {
		name: 'devflare-fetch-style-probe',
		resolveId(id) {
			const isVirtual = id === PROBE_ENTRY_ID || id.startsWith('cloudflare:')
			return isVirtual ? `${VIRTUAL_ID_PREFIX}${id}` : null
		},
		load(id) {
			if (!id.startsWith(VIRTUAL_ID_PREFIX)) {
				return null
			}

			const virtualId = id.slice(VIRTUAL_ID_PREFIX.length)
			const code =
				virtualId === PROBE_ENTRY_ID
					? probeEntrySource(fetchSurfacePath)
					: (CLOUDFLARE_MODULE_SOURCES[virtualId] ?? 'export {}')

			return { code, moduleType: 'js' }
		}
	}
}

/**
 * @description The module the worker thread runs: it posts the violation, or `null`.
 *
 * `resolveFetchHandler` throws when a module exports more than one primary
 * entry. That is a different fault with its own runtime error, so here it only
 * means there is no single handler to check.
 *
 * @param fetchSurfacePath - absolute path of the module under test
 * @returns JavaScript source
 */
function probeEntrySource(fetchSurfacePath: string): string {
	return `
import { parentPort } from 'node:worker_threads'
import * as surface from ${JSON.stringify(fetchSurfacePath.replace(/\\/g, '/'))}
import { assertExplicit2ArgStyle, resolveFetchHandler } from 'devflare/runtime'

function findHandler() {
	try {
		return resolveFetchHandler(surface)
	} catch {
		return null
	}
}

function findViolation() {
	const handler = findHandler()
	if (!handler) return null

	try {
		assertExplicit2ArgStyle(handler)
		return null
	} catch (error) {
		return error.message
	}
}

parentPort.postMessage({ violation: findViolation() })
`
}

/**
 * @description Runs a probe bundle in a worker thread until it posts its answer,
 * fails, ends without one, or runs out of time. The thread is gone afterwards.
 * @param bundlePath - absolute path of the bundle
 * @returns the answer
 */
async function runProbeBundle(bundlePath: string): Promise<FetchStyleProbeResult> {
	// `stdout`/`stderr` keep what the module prints out of devflare's own output.
	const worker = new Worker(bundlePath, { stdout: true, stderr: true })
	let timer: ReturnType<typeof setTimeout> | undefined

	try {
		return await new Promise<FetchStyleProbeResult>((settle) => {
			const giveUp = (reason: string) => settle({ status: 'unknown', reason })

			worker.once('message', (message: { violation: string | null }) =>
				settle({ status: 'checked', violation: message.violation })
			)
			worker.once('error', (error) => giveUp(describeError(error)))
			worker.once('exit', () => giveUp('the module never finished loading'))
			timer = setTimeout(
				() => giveUp(`the module was still loading after ${PROBE_TIMEOUT_MS / 1000}s`),
				PROBE_TIMEOUT_MS
			)
		})
	} finally {
		clearTimeout(timer)
		await worker.terminate()
	}
}

/**
 * @description One line saying what went wrong. A failed bundle's own message is
 * only a count, so its first error speaks for it.
 * @param error - whatever was thrown
 * @returns the first non-empty line of its message
 */
function describeError(error: unknown): string {
	const [bundleError] = (error as { errors?: unknown[] } | null)?.errors ?? []
	if (bundleError) {
		return describeError(bundleError)
	}

	// rolldown colours its messages whatever the output is.
	const message = stripVTControlCharacters(error instanceof Error ? error.message : String(error))
	const firstLine = message.split('\n').find((line) => line.trim() !== '')
	return firstLine?.trim() ?? 'unknown error'
}
