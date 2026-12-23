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
import { dirname, resolve } from 'pathe'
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
const PROBE_PRELUDE_ID = 'devflare:fetch-style-probe-prelude'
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

/**
 * What Vite puts in place of `import.meta.env` for a production build. Bun would
 * answer with its environment, and Node has nothing there.
 */
const IMPORT_META_ENV = JSON.stringify({ MODE: 'production', PROD: true, DEV: false, SSR: true })

/**
 * @description The module evaluated before the one under test: it evens out what
 * Node, Bun and workerd offer, and keeps console output out of devflare's own.
 *
 * The silencing is done here rather than with the thread's `stdout`/`stderr`
 * options, which Bun before 1.3.6 answers with a printed stack trace. `require`
 * is what a bundled CommonJS dependency calls for a Node builtin; an ES module
 * has one in Bun and none in Node. The bundle's path is written out, because a
 * config may define `import.meta.url` as something else.
 *
 * @param bundlePath - absolute path of the bundle
 * @returns JavaScript source
 */
function probePreludeSource(bundlePath: string): string {
	return `
import { createRequire } from 'node:module'

for (const [name, member] of Object.entries(console)) {
	if (typeof member === 'function') console[name] = () => {}
}

globalThis.require ??= createRequire(${JSON.stringify(bundlePath)})
globalThis.self ??= globalThis
globalThis.addEventListener ??= () => {}
globalThis.caches ??= {}
globalThis.HTMLRewriter ??= class HTMLRewriter {}
globalThis.WebSocketPair ??= class WebSocketPair {}
`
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
 * check on its handler. Node and Bun load the same bundle, so they agree on every
 * module that uses nothing only one of them has.
 * Side effect: writes a temporary directory and removes it again.
 * @param fetchSurfacePath - absolute path of the module
 * @param options - how to bundle it
 * @returns the check's result; a module that cannot be bundled or evaluated is
 *   `unknown`, never an error
 */
export async function probeFetchHandlerStyle(
	fetchSurfacePath: string,
	options: FetchStyleProbeOptions
): Promise<FetchStyleProbeResult> {
	// → GOTCHA: a directory of its own per probe. Bun before 1.5 remembers what a
	//   directory held when it first loaded something from it, and does not find
	//   the bundle of a second probe beside the first one's.
	const probeDir = generatedDir(
		options.cwd,
		'worker-entrypoints',
		`fetch-style-probe-${randomUUID()}`
	)
	// `.mjs`, because the app's package.json may say its `.js` files are CommonJS.
	const bundlePath = resolve(probeDir, 'probe.mjs')

	try {
		await writeProbeBundle(fetchSurfacePath, bundlePath, options)
		return await runProbeBundle(bundlePath)
	} catch (error) {
		return { status: 'unknown', reason: describeError(error) }
	} finally {
		await removeProbeDirectory(probeDir)
	}
}

/**
 * @description Removes a probe's directory. One that stays locked is left where
 * it is, with a process warning: it harms nothing, and the answer is already known.
 * @param probeDir - absolute path of the directory
 */
async function removeProbeDirectory(probeDir: string): Promise<void> {
	const fs = await import('node:fs/promises')

	try {
		await fs.rm(probeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
	} catch (error) {
		process.emitWarning(`[devflare] Could not remove ${probeDir}: ${describeError(error)}`)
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
	const probeDir = dirname(bundlePath)
	await fs.mkdir(probeDir, { recursive: true })

	const { inputOptions } = resolveWorkerCompatibleRolldownConfig({
		cwd: options.cwd,
		inputFile: PROBE_ENTRY_ID,
		outFile: bundlePath,
		alias: await resolveInternalAliasMap(probeDir),
		platform: 'browser',
		rolldownOptions: options.rolldownOptions,
		defaultTsconfigMode: 'if-present'
	})

	const { rolldown } = await import('rolldown')
	const bundle = await rolldown({
		...inputOptions,
		external: bundlingCloudflareModules(inputOptions.external),
		plugins: [createProbePlugin(fetchSurfacePath, bundlePath), inputOptions.plugins],
		shimMissingExports: true,
		transform: {
			...inputOptions.transform,
			define: { 'import.meta.env': IMPORT_META_ENV, ...inputOptions.transform?.define }
		},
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
 * @param bundlePath - absolute path the bundle is written to
 * @returns the rolldown plugin
 */
function createProbePlugin(fetchSurfacePath: string, bundlePath: string): RolldownPlugin {
	return {
		name: 'devflare-fetch-style-probe',
		resolveId(id) {
			const isVirtual =
				id === PROBE_ENTRY_ID || id === PROBE_PRELUDE_ID || id.startsWith('cloudflare:')
			return isVirtual ? `${VIRTUAL_ID_PREFIX}${id}` : null
		},
		load(id) {
			if (!id.startsWith(VIRTUAL_ID_PREFIX)) {
				return null
			}

			const virtualId = id.slice(VIRTUAL_ID_PREFIX.length)
			if (virtualId === PROBE_ENTRY_ID) {
				return { code: probeEntrySource(fetchSurfacePath), moduleType: 'js' }
			}
			if (virtualId === PROBE_PRELUDE_ID) {
				return { code: probePreludeSource(bundlePath), moduleType: 'js' }
			}
			return { code: CLOUDFLARE_MODULE_SOURCES[virtualId] ?? 'export {}', moduleType: 'js' }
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
import '${PROBE_PRELUDE_ID}'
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
	const worker = new Worker(bundlePath)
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
		// → GOTCHA: in this order. In older Bun (seen up to 1.3.10) a worker that is
		//   being ended does not keep the process alive; with the timer gone as well,
		//   the process ends right here, mid-build, with exit code 0. No test sees
		//   that: the suite runs on a Bun where either order works.
		await worker.terminate()
		clearTimeout(timer)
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
