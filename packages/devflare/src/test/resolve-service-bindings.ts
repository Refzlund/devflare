// =============================================================================
// Service Binding Resolution — Resolves service bindings for multi-worker tests
// =============================================================================
// When createTestContext detects service bindings with __ref metadata,
// this module resolves the referenced worker configs and bundles their scripts.
// =============================================================================

import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import {
	type DevflareConfig,
	type DevflareConfigInput,
	type DOBindingRef,
	type DurableObjectBinding,
	getLocalD1DatabaseIdentifier,
	getLocalKVNamespaceIdentifier,
	normalizeDOBinding,
	normalizeR2Binding
} from '../config'
import type { RefResult, WorkerBinding } from '../config/ref'
import { containersConfigSchema } from '../config/schema-runtime'
import {
	buildAiSearchInstancesConfig,
	buildAiSearchNamespacesConfig,
	buildArtifactsConfig,
	buildDispatchNamespacesConfig,
	buildHyperdrivesConfig,
	buildMediaConfig,
	buildMtlsCertificatesConfig,
	buildPipelinesConfig,
	buildQueueConsumers,
	buildQueueProducers,
	buildRateLimitsConfig,
	buildSecretsStoreConfig,
	buildSendEmailConfig,
	buildVersionMetadataConfig,
	buildWorkerLoadersConfig,
	buildWorkflowsConfig
} from '../dev-server/miniflare-bindings'
import { findDurableObjectClasses } from '../transform/durable-object'
import { transformWorkerEntrypoint } from '../transform/worker-entrypoint'
import { discoverEntrypointsSync } from '../utils/entrypoint-discovery'
import { DEFAULT_DO_PATTERN, findFilesSync } from '../utils/glob'
import {
	areLocalContainersDisabled,
	attachDurableObjectContainers,
	ENABLE_CONTAINERS_ENV,
	findExportedWorkerEntrypoints,
	type MiniflareContainerEngineOption,
	type MiniflareDurableObjectEntry,
	planLocalDurableObjectContainers,
	prepareLocalDurableObjectContainers
} from './durable-object-containers'
import {
	type ReferencedEnv,
	resolveReferencedConfig,
	resolveReferencedConfigDir
} from './referenced-config'

// -----------------------------------------------------------------------------
// Bun Runtime Detection
// -----------------------------------------------------------------------------

function getBunRuntime():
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

// Entrypoint discovery imported from shared utils: discoverEntrypointsSync

// -----------------------------------------------------------------------------
// DO File Discovery
// -----------------------------------------------------------------------------

/**
 * Discover DO files matching do.*.ts/js pattern recursively in a directory
 * Uses the same glob pattern as the rest of the codebase for consistency.
 * Returns map of className -> filePath
 */
function discoverDOFilesSync(
	dir: string,
	pattern: string = DEFAULT_DO_PATTERN
): Map<string, string> {
	const classToPath = new Map<string, string>()

	try {
		const files = findFilesSync(pattern, { cwd: dir })

		for (const filePath of files) {
			try {
				const code = readFileSync(filePath, 'utf-8')
				const classNames = findDurableObjectClasses(code)

				for (const className of classNames) {
					if (!classToPath.has(className)) {
						classToPath.set(className, filePath)
					}
				}
			} catch {
				// Skip unreadable files
			}
		}
	} catch {
		// Glob failed — return empty map
	}

	return classToPath
}

// -----------------------------------------------------------------------------
// Bundle Cache
// -----------------------------------------------------------------------------

/**
 * Cache for bundled worker scripts to avoid re-bundling in repeated test runs.
 * Key: entryPath + entrypoint, Value: bundled script code
 */
const bundleCache = new Map<string, string>()

/**
 * Clear the bundle cache (useful between test suites)
 */
export function clearBundleCache(): void {
	bundleCache.clear()
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/**
 * Resolved worker configuration for Miniflare
 */
export interface ResolvedWorker {
	/** Worker name */
	name: string
	/** Bundled script code */
	script: string
	/** Whether the script uses ES modules */
	modules: boolean
	/** Compatibility date */
	compatibilityDate: string
	compatibilityFlags?: string[]
	bindings?: Record<string, unknown>
	kvNamespaces?: Record<string, string>
	r2Buckets?: Record<string, string>
	d1Databases?: Record<string, string>
	queueProducers?: Record<string, { queueName: string }>
	queueConsumers?: Record<string, Record<string, unknown>>
	/** Service bindings to other workers */
	serviceBindings?: Record<string, { name: string; entrypoint?: string }>
	/** Durable Object bindings for classes hosted by this worker or another script */
	durableObjects?: Record<string, MiniflareDurableObjectEntry>
	ratelimits?: Record<string, { namespace_id: string; simple: { limit: number; period: 10 | 60 } }>
	versionMetadata?: string
	workerLoaders?: Record<string, Record<string, never>>
	mtlsCertificates?: Record<string, { certificate_id: string }>
	dispatchNamespaces?: Record<string, { namespace: string }>
	workflows?: Record<
		string,
		{
			name: string
			className: string
			scriptName?: string
			stepLimit?: number
		}
	>
	pipelines?: Record<string, string | { pipeline: string }>
	hyperdrives?: Record<string, string>
	media?: { binding: string }
	artifacts?: Record<string, { namespace: string }>
	aiSearchNamespaces?: Record<string, { namespace: string }>
	aiSearchInstances?: Record<string, { instance_name: string }>
	secretsStoreSecrets?: Record<string, { store_id: string; secret_name: string }>
	email?: {
		send_email: Array<{
			name: string
			destination_address?: string
			allowed_destination_addresses?: string[]
			allowed_sender_addresses?: string[]
		}>
	}
}

/**
 * Result of resolving service bindings
 */
export interface ServiceBindingResolution {
	/** All resolved workers (including primary) */
	workers: ResolvedWorker[]
	/** Service bindings for the primary worker */
	primaryServiceBindings: Record<string, { name: string; entrypoint?: string }>
	/**
	 * Miniflare's shared `containerEngine`, when a referenced worker's Durable
	 * Objects carry `durable_object` containers that were attached.
	 */
	containerEngine?: MiniflareContainerEngineOption
}

function findDefaultServiceWorkerEntrypoint(refConfigDir: string): string | null {
	// The default service-binding RPC surface is the conventional `worker.{ts,js}`
	// (transformed into a WorkerEntrypoint), looked up at the referenced config's
	// root (e.g. case5's `math-service/worker.ts`) and the conventional `src/`
	// location. This is deliberately distinct from `files.fetch` (the HTTP fetch
	// handler) — the fetch file must NOT be bundled as the RPC surface.
	for (const candidate of ['worker.ts', 'worker.js', 'src/worker.ts', 'src/worker.js']) {
		const absolutePath = resolve(refConfigDir, candidate)
		if (existsSync(absolutePath)) {
			return absolutePath
		}
	}

	return null
}

function buildRawServiceBindings(
	services: NonNullable<NonNullable<DevflareConfig['bindings']>['services']> | undefined
): Record<string, { name: string; entrypoint?: string }> | undefined {
	if (!services || Object.keys(services).length === 0) {
		return undefined
	}

	return Object.fromEntries(
		Object.entries(services).map(([bindingName, binding]) => [
			bindingName,
			{
				name: binding.service,
				...(binding.entrypoint && { entrypoint: binding.entrypoint })
			}
		])
	)
}

function buildReferencedWorkerRuntimeConfig(config: DevflareConfig): Partial<ResolvedWorker> {
	const bindings = (config.bindings ?? {}) as NonNullable<DevflareConfig['bindings']>
	const queueProducers = buildQueueProducers(bindings)
	const queueConsumers = buildQueueConsumers(bindings)
	const rateLimits = buildRateLimitsConfig(bindings)
	const versionMetadata = buildVersionMetadataConfig(bindings)
	const workerLoaders = buildWorkerLoadersConfig(bindings)
	const mtlsCertificates = buildMtlsCertificatesConfig(bindings)
	const dispatchNamespaces = buildDispatchNamespacesConfig(bindings)
	const workflows = buildWorkflowsConfig(bindings)
	const pipelines = buildPipelinesConfig(bindings)
	const hyperdrives = buildHyperdrivesConfig(bindings)
	const media = buildMediaConfig(bindings)
	const artifacts = buildArtifactsConfig(bindings)
	const aiSearchNamespaces = buildAiSearchNamespacesConfig(bindings)
	const aiSearchInstances = buildAiSearchInstancesConfig(bindings)
	const secretsStoreSecrets = buildSecretsStoreConfig(bindings, config.secretsStoreId)
	const email = buildSendEmailConfig(bindings)
	const serviceBindings = buildRawServiceBindings(bindings.services)

	return {
		...(config.compatibilityFlags && { compatibilityFlags: config.compatibilityFlags }),
		...(config.vars && { bindings: config.vars }),
		...(bindings.kv && {
			kvNamespaces: Object.fromEntries(
				Object.entries(bindings.kv).map(([bindingName, bindingConfig]) => [
					bindingName,
					getLocalKVNamespaceIdentifier(bindingConfig)
				])
			)
		}),
		...(bindings.r2 && {
			r2Buckets: Object.fromEntries(
				Object.entries(bindings.r2).map(([bindingName, bindingConfig]) => [
					bindingName,
					normalizeR2Binding(bindingConfig).bucketName
				])
			)
		}),
		...(bindings.d1 && {
			d1Databases: Object.fromEntries(
				Object.entries(bindings.d1).map(([bindingName, bindingConfig]) => [
					bindingName,
					getLocalD1DatabaseIdentifier(bindingConfig)
				])
			)
		}),
		...(queueProducers && { queueProducers }),
		...(queueConsumers && { queueConsumers }),
		...(rateLimits && { ratelimits: rateLimits }),
		...(versionMetadata && { versionMetadata }),
		...(workerLoaders && { workerLoaders }),
		...(mtlsCertificates && { mtlsCertificates }),
		...(dispatchNamespaces && { dispatchNamespaces }),
		...(workflows && { workflows }),
		...(pipelines && { pipelines }),
		...(hyperdrives && { hyperdrives }),
		...(media && { media }),
		...(artifacts && { artifacts }),
		...(aiSearchNamespaces && { aiSearchNamespaces }),
		...(aiSearchInstances && { aiSearchInstances }),
		...(secretsStoreSecrets && { secretsStoreSecrets }),
		...(email && { email }),
		...(serviceBindings && { serviceBindings })
	}
}

/** Options for {@link resolveServiceBindingsFor}. */
export interface ResolveServiceBindingsOptions {
	/**
	 * The env referenced workers get. There is no default on purpose: a caller whose result can
	 * reach a build output must name a mode, and only one that cannot may say `'local'`.
	 */
	referencedEnv: ReferencedEnv
	/**
	 * What to do with a referenced worker's `durable_object` containers; see
	 * {@link ReferencedContainerMode}. @default 'ignore'
	 */
	containers?: ReferencedContainerMode
}

/**
 * How a referenced worker's `durable_object` containers are treated.
 *
 * - `attach`: build their images and attach them to the worker that hosts the
 *   Durable Object, so `ctx.container` is real there (createTestContext and
 *   `devflare dev`).
 * - `refuse`: throw when there are any, for a runtime that cannot run them
 *   (workspace dev), so `ctx.container` is never silently undefined.
 * - `ignore`: leave them out. For callers whose result can reach a build
 *   output (the Vite plugin), where starting an engine would be wrong.
 */
export type ReferencedContainerMode = 'attach' | 'refuse' | 'ignore'

/** A Durable Object class to host, and the module it comes from. */
interface DurableObjectClassToBundle {
	bindingName: string
	className: string
	scriptPath: string
}

/** What a referenced worker's Durable Object host needs for its containers. */
interface ReferencedContainerSetup {
	/** `WorkerEntrypoint` classes to export beside the classes, for `ctx.exports`. */
	entrypointExports: Array<{ name: string; scriptPath: string }>
	/** Attach the prepared containers to the host's namespaces. */
	attach(
		durableObjects: Record<string, MiniflareDurableObjectEntry>
	): Record<string, MiniflareDurableObjectEntry>
	/** The engine option, when containers were prepared. */
	containerEngine?: MiniflareContainerEngineOption
}

/**
 * Prepare a referenced worker's `durable_object` containers by `mode`.
 *
 * Side effects under `attach`: builds or pulls images (see
 * prepareLocalDurableObjectContainers).
 *
 * @param refConfig - The referenced worker's config, parsed or not; only its
 *   `containers` are read.
 * @param refConfigDir - Its directory.
 * @param workerName - Its name, for messages.
 * @param doClasses - The classes its host bundles.
 * @param mode - attach, refuse or ignore.
 * @returns The exports and attachment for the host; a no-op one when there is
 *   nothing to attach.
 * @throws Under `refuse` when it declares any (and they are not turned off),
 *   and under `attach` as prepareLocalDurableObjectContainers does.
 */
async function prepareReferencedContainers(
	refConfig: Pick<DevflareConfigInput, 'containers'>,
	refConfigDir: string,
	workerName: string,
	doClasses: DurableObjectClassToBundle[],
	mode: ReferencedContainerMode
): Promise<ReferencedContainerSetup> {
	const none: ReferencedContainerSetup = { entrypointExports: [], attach: (dos) => dos }
	if (mode === 'ignore') return none

	// A cross-worker Durable Object's referenced config arrives unparsed, so its
	// containers are validated here, by the same schema the worker's own uses.
	const containerConfig = { containers: containersConfigSchema.parse(refConfig.containers) }

	if (mode === 'refuse') {
		const planned = planLocalDurableObjectContainers(containerConfig, refConfigDir)
		if (planned.length > 0 && !areLocalContainersDisabled(process.env)) {
			const classNames = planned.map((container) => container.className).join(', ')
			throw new Error(
				`Referenced worker "${workerName}" declares durable_object containers (${classNames}), which this runtime does not run. Run it under \`devflare dev\` or createTestContext(), or set ${ENABLE_CONTAINERS_ENV}=0 to start without containers.`
			)
		}
		return none
	}

	const prepared = await prepareLocalDurableObjectContainers({
		config: containerConfig,
		configDir: refConfigDir
	})
	if (!prepared) return none

	const entrypointExports: Array<{ name: string; scriptPath: string }> = []
	const taken = new Set(doClasses.map((doClass) => doClass.className))
	for (const doClass of doClasses) {
		if (!prepared.containersByClassName.has(doClass.className)) continue
		for (const name of findExportedWorkerEntrypoints(readFileSync(doClass.scriptPath, 'utf-8'))) {
			if (taken.has(name)) continue
			taken.add(name)
			entrypointExports.push({ name, scriptPath: doClass.scriptPath })
		}
	}

	const bindingClassNames = new Map(
		doClasses.map((doClass) => [doClass.bindingName, doClass.className])
	)
	return {
		entrypointExports,
		containerEngine: prepared.containerEngine,
		attach: (durableObjects) =>
			attachDurableObjectContainers(
				durableObjects,
				bindingClassNames,
				prepared.containersByClassName
			)
	}
}

interface ReferencedDurableObjectResolution {
	workers: ResolvedWorker[]
	bindings: Record<string, { className: string; scriptName: string }>
	/** Set when the host's Durable Objects carry attached containers. */
	containerEngine?: MiniflareContainerEngineOption
}

async function resolveReferencedLocalDurableObjects(
	config: DevflareConfig,
	configDir: string,
	workerName: string,
	serviceBindings: Record<string, { name: string; entrypoint?: string }> = {},
	containerMode: ReferencedContainerMode = 'ignore'
): Promise<ReferencedDurableObjectResolution> {
	const doPattern = config.files?.durableObjects
	const dosConfig = config.bindings?.durableObjects

	if (typeof doPattern !== 'string' || !dosConfig || Object.keys(dosConfig).length === 0) {
		return { workers: [], bindings: {} }
	}

	const discoveredDOs = discoverDOFilesSync(configDir, doPattern)
	const doClasses: DurableObjectClassToBundle[] = []

	for (const [bindingName, rawDoConfig] of Object.entries(dosConfig)) {
		const doConfig = normalizeDOBinding(rawDoConfig as DurableObjectBinding)
		if (doConfig.kind !== 'local') {
			continue
		}

		const scriptPath = discoveredDOs.get(doConfig.className)
		if (!scriptPath) {
			console.warn(
				`[devflare] DO "${bindingName}" (class: ${doConfig.className}) not found in files.durableObjects for "${workerName}"`
			)
			continue
		}

		doClasses.push({ bindingName, className: doConfig.className, scriptPath })
	}

	if (doClasses.length === 0) {
		return { workers: [], bindings: {} }
	}

	const doWorkerName = `${workerName}-durable-objects`
	const containers = await prepareReferencedContainers(
		config,
		configDir,
		workerName,
		doClasses,
		containerMode
	)
	const script = await bundleDOClasses(doClasses, doWorkerName, containers.entrypointExports)
	if (!script) {
		return { workers: [], bindings: {} }
	}

	const durableObjects = containers.attach(
		Object.fromEntries(doClasses.map((do_) => [do_.bindingName, do_.className]))
	)
	const runtimeConfig = buildReferencedWorkerRuntimeConfig(config)
	const doRuntimeConfig = { ...runtimeConfig }
	delete doRuntimeConfig.queueConsumers
	const mergedServiceBindings = {
		...(runtimeConfig.serviceBindings ?? {}),
		...serviceBindings
	}

	return {
		workers: [
			{
				name: doWorkerName,
				script,
				modules: true,
				compatibilityDate: config.compatibilityDate,
				...doRuntimeConfig,
				...(Object.keys(mergedServiceBindings).length > 0 && {
					serviceBindings: mergedServiceBindings
				}),
				durableObjects
			}
		],
		...(containers.containerEngine && { containerEngine: containers.containerEngine }),
		bindings: Object.fromEntries(
			doClasses.map((do_) => [
				do_.bindingName,
				{
					className: do_.className,
					scriptName: doWorkerName
				}
			])
		)
	}
}

// -----------------------------------------------------------------------------
// Main API
// -----------------------------------------------------------------------------

/**
 * Check if a config has service bindings that need multi-worker setup
 */
export function hasServiceBindings(config: DevflareConfig): boolean {
	const services = config.bindings?.services
	if (!services) return false
	return Object.keys(services).length > 0
}

/**
 * Resolve service bindings from a config
 * Returns the workers array and service bindings for Miniflare setup
 */
export async function resolveServiceBindings(
	config: DevflareConfig,
	configDir: string,
	seenWorkers: Set<string> = new Set()
): Promise<ServiceBindingResolution> {
	return resolveServiceBindingsFor(config, configDir, { referencedEnv: 'local' }, seenWorkers)
}

/**
 * @description {@link resolveServiceBindings}, with the referenced workers' env resolved for the
 * runtime the result will feed. Kept off the public signature, which is the local-runtime one.
 * @param config - the config whose `bindings.services` to resolve
 * @param configDir - the directory each ref's `configPath` is relative to
 * @param options - which env the referenced workers get; see {@link ResolveServiceBindingsOptions}
 * @param seenWorkers - workers already resolved higher up a nested chain, to stop a cycle
 * @returns the referenced workers and the primary worker's service bindings
 * @throws {EnvVarResolutionError} When a referenced worker's required var has no value.
 * @throws {EnvVarParseError} When a referenced worker's var parser throws.
 */
export async function resolveServiceBindingsFor(
	config: DevflareConfig,
	configDir: string,
	options: ResolveServiceBindingsOptions,
	seenWorkers: Set<string> = new Set()
): Promise<ServiceBindingResolution> {
	const services = config.bindings?.services
	if (!services) {
		return { workers: [], primaryServiceBindings: {} }
	}

	// Track resolved workers by name to avoid duplicates
	const workersByName = new Map<string, ResolvedWorker>()
	const primaryServiceBindings: Record<string, { name: string; entrypoint?: string }> = {}
	let containerEngine: MiniflareContainerEngineOption | undefined

	for (const [bindingName, binding] of Object.entries(services)) {
		const workerBinding = binding as WorkerBinding
		const ref = workerBinding.__ref

		if (ref) {
			// Resolve the ref if it has an __import function (new API)
			if ('__import' in ref && typeof ref.__import === 'function') {
				await ref.resolve()
			}

			const workerName = ref.name
			const entrypoint = workerBinding.entrypoint

			// Bundling a referenced worker needs Bun. Under Node — `devflare dev` runs its Vite child
			// there — none can be built, so its env files are not read either: reading them could only
			// fail on a variable for a worker that is never served.
			if (!getBunRuntime()) {
				console.warn(
					`[devflare] Not building service worker "${workerName}" for binding "${bindingName}": ` +
						'bundling it needs the Bun runtime, and this process is not running under Bun.'
				)
			} else if (!workersByName.has(workerName) && !seenWorkers.has(workerName)) {
				// Only resolve worker once per unique worker name
				// bundleAllEntrypoints will include the default worker entrypoint plus
				// all named entrypoints discovered from files.entrypoints.
				const refConfig = await resolveReferencedConfig(ref, configDir, options.referencedEnv)
				const worker = await resolveRefWorker(ref, entrypoint, configDir, refConfig)
				if (worker) {
					const refConfigDir = resolveReferencedConfigDir(ref, configDir)
					if (ref.config && refConfigDir) {
						const nested = await resolveServiceBindingsFor(
							refConfig,
							refConfigDir,
							options,
							new Set([...seenWorkers, workerName])
						)
						worker.serviceBindings = {
							...(worker.serviceBindings ?? {}),
							...nested.primaryServiceBindings
						}
						for (const nestedWorker of nested.workers) {
							if (!workersByName.has(nestedWorker.name)) {
								workersByName.set(nestedWorker.name, nestedWorker)
							}
						}
						containerEngine ??= nested.containerEngine

						const localDOs = await resolveReferencedLocalDurableObjects(
							refConfig,
							refConfigDir,
							workerName,
							nested.primaryServiceBindings,
							options.containers
						)
						containerEngine ??= localDOs.containerEngine
						worker.durableObjects = {
							...(worker.durableObjects ?? {}),
							...localDOs.bindings
						}
						for (const doWorker of localDOs.workers) {
							if (!workersByName.has(doWorker.name)) {
								workersByName.set(doWorker.name, doWorker)
							}
						}
					}
					workersByName.set(workerName, worker)
				}
			}

			primaryServiceBindings[bindingName] = {
				name: workerName,
				...(entrypoint && { entrypoint })
			}
		} else {
			// No ref, just use the service binding as-is
			// This means the worker must be set up separately
			primaryServiceBindings[bindingName] = {
				name: workerBinding.service,
				...(workerBinding.entrypoint && { entrypoint: workerBinding.entrypoint })
			}
		}
	}

	return {
		workers: [...workersByName.values()],
		primaryServiceBindings,
		...(containerEngine && { containerEngine })
	}
}

/**
 * Resolve a referenced worker config to a bundled script.
 * Bundles the default `worker.{ts,js}` (root) or `src/worker.{ts,js}` RPC
 * surface plus any named entrypoints discovered from `files.entrypoints` into a
 * single script.
 */
async function resolveRefWorker(
	ref: RefResult,
	_entrypoint: string | undefined, // Ignored - we bundle all entrypoints
	parentConfigDir: string,
	config: DevflareConfig
): Promise<ResolvedWorker | null> {
	const refConfigDir = resolveReferencedConfigDir(ref, parentConfigDir)
	if (!refConfigDir) {
		console.warn(`[devflare] Cannot resolve worker "${ref.name}" - configPath not available`)
		return null
	}

	// Collect all entrypoints to bundle
	const entrypoints: Array<{ path: string; className: string; isWorkerTs: boolean }> = []

	// 1. Default worker RPC surface from worker.{ts,js} (root) or src/worker.{ts,js}
	const workerEntrypointPath = findDefaultServiceWorkerEntrypoint(refConfigDir)

	if (workerEntrypointPath) {
		entrypoints.push({
			path: workerEntrypointPath,
			className: 'Worker',
			isWorkerTs: true
		})
	}

	// 2. Auto-discover named entrypoints from files.entrypoints (or the default pattern)
	if (config.files?.entrypoints !== false) {
		const discoveredEntrypoints = discoverEntrypointsSync(
			refConfigDir,
			typeof config.files?.entrypoints === 'string' ? config.files.entrypoints : undefined
		)

		for (const ep of discoveredEntrypoints) {
			entrypoints.push({
				path: ep.filePath,
				className: ep.className,
				isWorkerTs: false // files.entrypoints files already export WorkerEntrypoint classes
			})
		}
	}

	if (entrypoints.length === 0) {
		console.warn(`[devflare] Worker "${ref.name}" has no entry points`)
		return null
	}

	// Bundle all entrypoints into a single script
	const script = await bundleAllEntrypoints(entrypoints, ref.name)
	if (!script) return null

	return {
		name: ref.name,
		script,
		modules: true,
		compatibilityDate: config.compatibilityDate ?? '2025-01-01',
		...buildReferencedWorkerRuntimeConfig(config)
	}
}

/**
 * Bundle multiple entrypoints into a single worker script
 */
async function bundleAllEntrypoints(
	entrypoints: Array<{ path: string; className: string; isWorkerTs: boolean }>,
	workerName: string
): Promise<string | null> {
	// Check cache first (use all paths as cache key)
	const cacheKey = entrypoints.map((ep) => `${ep.path}::${ep.className}`).join('|')
	const cached = bundleCache.get(cacheKey)
	if (cached) {
		return cached
	}

	const bun = getBunRuntime()
	if (!bun) {
		console.warn(
			`[devflare] Cannot bundle service worker "${workerName}" — the Bun runtime is required to bundle worker scripts, ` +
				'but this process is not running under Bun. The service binding will be left unresolved. ' +
				'Run your tests with `bun test` (or the devflare test runner) to enable multi-worker service bindings.'
		)
		return null
	}

	try {
		const { readFileSync, writeFileSync, mkdirSync, unlinkSync } = await import('fs')

		// Create a virtual entry file that re-exports all entrypoints
		const imports: string[] = []
		const exports: string[] = []
		let defaultExportClass: string | null = null

		for (let i = 0; i < entrypoints.length; i++) {
			const ep = entrypoints[i]
			const sourceCode = readFileSync(ep.path, 'utf-8')

			if (ep.isWorkerTs) {
				// Transform worker.ts to WorkerEntrypoint class
				const result = transformWorkerEntrypoint(sourceCode, ep.path, {
					className: ep.className,
					injectContext: false
				})

				if (result) {
					// Write transformed code to temp file
					const tempDir = join(dirname(ep.path), '.devflare')
					mkdirSync(tempDir, { recursive: true })
					const tempPath = join(tempDir, `__${ep.className}_${i}.ts`)
					writeFileSync(tempPath, result.code)

					imports.push(`import { ${ep.className} } from '${tempPath.replace(/\\/g, '/')}'`)
					exports.push(ep.className)

					// The default worker.ts becomes the default export
					if (!defaultExportClass) {
						defaultExportClass = ep.className
					}
				}
			} else {
				// ep.*.ts already exports WorkerEntrypoint class - import directly
				imports.push(`import { ${ep.className} } from '${ep.path.replace(/\\/g, '/')}'`)
				exports.push(ep.className)
			}
		}

		// Create the unified entry file
		// Include default export for the Worker class (used when no entrypoint is specified)
		const defaultExport = defaultExportClass ? `\nexport default ${defaultExportClass}` : ''

		const entryCode = `
${imports.join('\n')}
export { ${exports.join(', ')} }${defaultExport}
`

		// Write entry file
		const tempDir = join(dirname(entrypoints[0].path), '.devflare')
		mkdirSync(tempDir, { recursive: true })
		const entryPath = join(tempDir, `__entry_${workerName}.ts`)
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
					`[devflare] Failed to bundle worker "${workerName}": ${result.logs.join('\n')}`
				)
				return null
			}

			const bundledCode = await result.outputs[0].text()

			// Cache the result
			bundleCache.set(cacheKey, bundledCode)

			return bundledCode
		} finally {
			// Clean up temp files
			try {
				unlinkSync(entryPath)
			} catch {
				// Ignore cleanup errors
			}
		}
	} catch (error) {
		console.warn(`[devflare] Error bundling worker "${workerName}":`, error)
		return null
	}
}

// -----------------------------------------------------------------------------
// Cross-Worker DO Binding Resolution
// -----------------------------------------------------------------------------

/**
 * Result of resolving cross-worker DO bindings
 */
export interface DOBindingResolution {
	/** Workers that host cross-worker DOs */
	workers: ResolvedWorker[]
	/** DO bindings for the primary worker (pointing to cross-worker DO hosting workers) */
	crossWorkerDOBindings: Record<string, { className: string; scriptName: string }>
	/** Set when a hosting worker's Durable Objects carry attached containers. */
	containerEngine?: MiniflareContainerEngineOption
}

/** Options for {@link resolveDOBindings}. */
export interface ResolveDOBindingsOptions {
	/** What to do with the referenced workers' `durable_object` containers. @default 'ignore' */
	containers?: ReferencedContainerMode
}

/**
 * Check if a config has cross-worker DO bindings
 */
export function hasCrossWorkerDOs(config: DevflareConfig): boolean {
	const dos = config.bindings?.durableObjects
	if (!dos) return false
	for (const doConfig of Object.values(dos)) {
		const normalized = normalizeDOBinding(doConfig)
		if (normalized.__ref) return true
	}
	return false
}

/**
 * Resolve cross-worker DO bindings
 * Returns workers to set up and DO bindings for the primary worker
 */
export async function resolveDOBindings(
	config: DevflareConfig,
	configDir: string,
	options: ResolveDOBindingsOptions = {}
): Promise<DOBindingResolution> {
	const dos = config.bindings?.durableObjects
	if (!dos) {
		return { workers: [], crossWorkerDOBindings: {} }
	}

	const workersByName = new Map<string, ResolvedWorker>()
	const crossWorkerDOBindings: Record<string, { className: string; scriptName: string }> = {}
	let containerEngine: MiniflareContainerEngineOption | undefined

	for (const [bindingName, rawDoConfig] of Object.entries(dos)) {
		// Check for __ref first (before normalizing) to detect cross-worker DOs
		const hasRef = typeof rawDoConfig === 'object' && '__ref' in rawDoConfig

		if (!hasRef) {
			// Local DO, skip (handled by regular DO bundling)
			continue
		}

		const ref = (rawDoConfig as DOBindingRef).__ref!

		// Resolve the ref BEFORE reading className/scriptName
		if ('__import' in ref && typeof ref.__import === 'function') {
			await ref.resolve()
		}

		// Now normalize after resolution - className will be correct
		const doConfig = normalizeDOBinding(rawDoConfig)
		const workerName = ref.name

		// Bundle the worker if not already done
		if (!workersByName.has(workerName)) {
			const resolved = await resolveDORefWorker(ref, configDir, options.containers ?? 'ignore')
			if (resolved) {
				workersByName.set(workerName, resolved.worker)
				containerEngine ??= resolved.containerEngine
			}
		}

		// Add the cross-worker DO binding
		crossWorkerDOBindings[bindingName] = {
			className: doConfig.className,
			scriptName: workerName
		}
	}

	return {
		workers: [...workersByName.values()],
		crossWorkerDOBindings,
		...(containerEngine && { containerEngine })
	}
}

/**
 * Resolve a referenced worker for DO hosting
 * Bundles the DO classes with RPC wrappers
 */
async function resolveDORefWorker(
	ref: RefResult,
	parentConfigDir: string,
	containerMode: ReferencedContainerMode
): Promise<{ worker: ResolvedWorker; containerEngine?: MiniflareContainerEngineOption } | null> {
	const config = ref.config
	if (!config) return null

	// Resolve the config path (handles relative paths and package specifiers); null for the
	// `<pending>` path a ref has when its import function's source names no specifier
	const refConfigDir = resolveReferencedConfigDir(ref, parentConfigDir)
	if (!refConfigDir) {
		console.warn(`[devflare] Cannot resolve DO worker "${ref.name}" - configPath not available`)
		return null
	}

	// Get DO classes from the referenced config
	const dosConfig = config.bindings?.durableObjects
	if (!dosConfig || Object.keys(dosConfig).length === 0) {
		console.warn(`[devflare] Referenced worker "${ref.name}" has no Durable Objects`)
		return null
	}

	// Auto-discover DO files in the referenced directory for classes without scriptName
	const discoveredDOs = discoverDOFilesSync(refConfigDir)

	// Collect DO classes to bundle
	const doClasses: DurableObjectClassToBundle[] = []

	for (const [bindingName, rawDoConfig] of Object.entries(dosConfig)) {
		const doConfig = normalizeDOBinding(rawDoConfig as DurableObjectBinding)
		const className = doConfig.className
		const scriptName = doConfig.scriptName

		if (scriptName) {
			// Explicit scriptName provided - resolve it
			const scriptPath = resolve(refConfigDir, 'src', scriptName)
			if (!existsSync(scriptPath)) {
				// Try without src/
				const altPath = resolve(refConfigDir, scriptName)
				if (!existsSync(altPath)) {
					console.warn(`[devflare] DO script not found: ${scriptPath} or ${altPath}`)
					continue
				}
				doClasses.push({ bindingName, className, scriptPath: altPath })
			} else {
				doClasses.push({ bindingName, className, scriptPath })
			}
		} else {
			// No scriptName - try to auto-discover from do.*.ts files
			const discoveredPath = discoveredDOs.get(className)
			if (discoveredPath) {
				doClasses.push({ bindingName, className, scriptPath: discoveredPath })
			} else {
				console.warn(
					`[devflare] DO "${bindingName}" (class: ${className}) not found in do.*.ts files in "${ref.name}"`
				)
			}
		}
	}

	if (doClasses.length === 0) {
		console.warn(`[devflare] No valid DO classes found in "${ref.name}"`)
		return null
	}

	const containers = await prepareReferencedContainers(
		config,
		refConfigDir,
		ref.name,
		doClasses,
		containerMode
	)

	// Bundle DO classes (native RPC, no wrappers needed)
	const script = await bundleDOClasses(doClasses, ref.name, containers.entrypointExports)
	if (!script) return null

	// Build DO bindings for Miniflare - use original class names (native RPC)
	const durableObjects: Record<string, string> = {}
	for (const do_ of doClasses) {
		durableObjects[do_.bindingName] = do_.className
	}

	return {
		worker: {
			name: ref.name,
			script,
			modules: true,
			compatibilityDate: config.compatibilityDate ?? '2025-01-01',
			durableObjects: containers.attach(durableObjects)
		},
		...(containers.containerEngine && { containerEngine: containers.containerEngine })
	}
}

/**
 * Bundle DO classes with RPC wrappers for Miniflare
 */
async function bundleDOClasses(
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
		const { writeFileSync, mkdirSync, unlinkSync } = await import('fs')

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
