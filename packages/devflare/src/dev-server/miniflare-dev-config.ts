// =============================================================================
// Dev Server — Top-level Miniflare config orchestrator
// =============================================================================
// Pure helper extracted from createDevServer().buildMiniflareConfig().
// Composes gateway + main app worker + DO workers + browser-binding worker
// from explicit inputs (no closures), so the multi-worker assembly logic can
// be unit-tested independently of the dev-server lifecycle.
// =============================================================================

import type { ConsolaInstance } from 'consola'
import { resolve } from 'pathe'
import { getBrowserBindingScript } from '../browser-shim/binding-worker'
import type { DOBundleResult } from '../bundler'
import type { DevflareConfig } from '../config'
import { getSingleBrowserBindingName } from '../config/schema'
import { buildLocalSecretServiceBindingConfig } from '../secrets/local-secrets'
import { buildLocalBindingShimServiceConfig } from '../shims/local-media-bindings'
import {
	attachDurableObjectContainers,
	type MiniflareDurableObjectContainerOption,
	type PreparedLocalDurableObjectContainers
} from '../test/durable-object-containers'
import {
	markSqliteDurableObjects,
	sqliteDurableObjectClassNames
} from '../test/durable-object-storage'
import type { resolveServiceBindings } from '../test/resolve-service-bindings'
import { generatedDir } from '../utils/generated-dir'
import type { RouteDiscoveryResult } from '../worker-entry/routes'
import { getGatewayScript } from './gateway-script'
import {
	buildAiSearchInstancesConfig,
	buildAiSearchNamespacesConfig,
	buildAnalyticsEngineConfig,
	buildArtifactsConfig,
	buildDispatchNamespacesConfig,
	buildFlagshipConfig,
	buildHyperdrivesConfig,
	buildImagesConfig,
	buildMediaConfig,
	buildMtlsCertificatesConfig,
	buildPipelinesConfig,
	buildQueueConsumers,
	buildQueueProducers,
	buildRateLimitsConfig,
	buildSecretsStoreConfig,
	buildSendEmailConfig,
	buildStreamConfig,
	buildStreamingTailConsumersConfig,
	buildTailConsumersConfig,
	buildVersionMetadataConfig,
	buildWorkerLoadersConfig,
	buildWorkflowsConfig
} from './miniflare-bindings'
import {
	buildServiceBindings,
	type MakeMiniflareWorkerContext,
	type MiniflareServiceBinding,
	makeMiniflareWorker
} from './miniflare-worker-config'
import { hasWorkerSurfacePaths, type WorkerSurfacePaths } from './worker-surface-paths'

const INTERNAL_APP_SERVICE_BINDING = '__DEVFLARE_APP'
type ServiceBindingResolution = Awaited<ReturnType<typeof resolveServiceBindings>>

export interface BuildMiniflareDevConfigInput {
	config: DevflareConfig
	cwd: string
	miniflarePort: number
	miniflareHost?: string
	persist: boolean
	enableVite: boolean
	debug: boolean
	mainWorkerSurfacePaths: WorkerSurfacePaths
	mainWorkerRoutes: RouteDiscoveryResult | null
	mainWorkerScriptPath: string | null
	bundledMainWorkerScriptPath: string | null
	workflowEntrypointScript: string
	browserShimPort: number
	doResult: DOBundleResult | null
	serviceBindingResolution?: ServiceBindingResolution | null
	/**
	 * Per-boot HMAC secret for the local R2 presign endpoint. Injected (with
	 * the gateway origin) as `DEVFLARE_R2_PRESIGN_*` vars into every worker
	 * when the config declares R2 bindings; ignored otherwise.
	 */
	r2PresignSecret?: string | null
	/**
	 * Extra plain-string vars merged into every worker's `bindings` on top of
	 * the R2-presign vars. Used by the workspace coordinator to inject an app's
	 * manifest `env` (e.g. `DOC_API_DEV_SEED`) as worker-visible vars. The
	 * single-app `devflare dev` path never passes this, so its output is
	 * unchanged.
	 */
	additionalInjectedVars?: Record<string, string>
	/**
	 * Prepared `durable_object` policy containers. Each is attached to the
	 * Durable Object worker that defines its class, so `ctx.container` is real
	 * there; `null` or omitted leaves every Durable Object without a container.
	 */
	localContainers?: PreparedLocalDurableObjectContainers | null
	logger?: ConsolaInstance
}

/**
 * Resolve the browser-facing origin of the local dev runtime, used inside
 * locally-presigned R2 URLs. Honors `server.publicUrl` (reverse proxy /
 * tunnel setups); otherwise derives `http(s)://<host>:<port>` from the
 * Miniflare listen address, normalizing wildcard hosts to `localhost`.
 */
export function resolveR2PresignOrigin(
	serverConfig: DevflareConfig['server'],
	miniflareHost: string,
	miniflarePort: number
): string {
	if (serverConfig?.publicUrl) {
		return serverConfig.publicUrl.replace(/\/$/, '')
	}
	const protocol = serverConfig?.https ? 'https' : 'http'
	const host = miniflareHost === '0.0.0.0' || miniflareHost === '::' ? 'localhost' : miniflareHost
	return `${protocol}://${host}:${miniflarePort}`
}

/**
 * Build the complete Miniflare configuration for the dev server.
 *
 * IMPORTANT: When using multi-worker setup, ALL workers must go in the
 * `workers` array. The FIRST worker is the entrypoint and receives all
 * HTTP requests. Top-level script/modules options are NOT used when
 * workers array is present.
 */
export function buildMiniflareDevConfig(input: BuildMiniflareDevConfigInput): any {
	const {
		config: loadedConfig,
		cwd,
		miniflarePort,
		miniflareHost = '127.0.0.1',
		persist,
		enableVite,
		debug,
		mainWorkerSurfacePaths,
		mainWorkerRoutes,
		mainWorkerScriptPath,
		bundledMainWorkerScriptPath,
		workflowEntrypointScript,
		browserShimPort,
		doResult,
		serviceBindingResolution,
		r2PresignSecret,
		additionalInjectedVars,
		localContainers,
		logger
	} = input

	const bindings = loadedConfig.bindings ?? {}
	// A worker's local miniflare state (D1/KV/R2/DO/cache) normally persists to `<cwd>/.devflare/data`. Set
	// DEVFLARE_PERSIST_DIR to point several `devflare dev` processes at ONE shared directory — the standard
	// local multi-worker pattern for sharing bindings (e.g. two workers that bind the SAME D1 in production
	// must also share it in dev). A relative value resolves against cwd (so `../../.devflare-shared/data` from
	// sibling apps lands on one path); an absolute value is used as-is. Unset ⇒ the original per-worker default.
	const persistPath = process.env.DEVFLARE_PERSIST_DIR
		? resolve(cwd, process.env.DEVFLARE_PERSIST_DIR)
		: generatedDir(cwd, 'data')
	const appWorkerName = loadedConfig.name
	const shouldRunMainWorker =
		!enableVite &&
		(hasWorkerSurfacePaths(mainWorkerSurfacePaths) || Boolean(mainWorkerRoutes?.routes.length))
	const queueProducers = buildQueueProducers(bindings)
	const queueConsumers = buildQueueConsumers(bindings)

	const serverConfig = loadedConfig.server
	const sharedOptions: any = {
		port: miniflarePort,
		host: miniflareHost,
		// Miniflare stores each resource in `<root>/<plugin>` (kv, r2, d1, cache, do, workflows,
		// images, stream) — the exact layout the per-resource `*Persist` paths used to spell out,
		// so data persisted before Miniflare 5 is found where it was left.
		resourcePersistencePath: persist ? persistPath : undefined,
		...(serverConfig?.https !== undefined && { https: serverConfig.https }),
		...(serverConfig?.httpsKeyPath !== undefined && { httpsKeyPath: serverConfig.httpsKeyPath }),
		...(serverConfig?.httpsCertPath !== undefined && {
			httpsCertPath: serverConfig.httpsCertPath
		}),
		...(serverConfig?.inspectorPort !== undefined && {
			inspectorPort: serverConfig.inspectorPort
		}),
		...(serverConfig?.inspectorHost !== undefined && {
			inspectorHost: serverConfig.inspectorHost
		}),
		...(serverConfig?.upstream !== undefined && { upstream: serverConfig.upstream }),
		...(serverConfig?.verbose !== undefined && { verbose: serverConfig.verbose }),
		...(serverConfig?.logRequests !== undefined && { logRequests: serverConfig.logRequests }),
		...(serverConfig?.cf !== undefined && { cf: serverConfig.cf }),
		...(serverConfig?.publicUrl !== undefined && { publicUrl: serverConfig.publicUrl })
	}

	const localBindingShimServiceConfig = buildLocalBindingShimServiceConfig(loadedConfig)
	const createServiceBindings = (extraBindings: Record<string, MiniflareServiceBinding> = {}) =>
		buildServiceBindings(bindings, {
			...(serviceBindingResolution?.primaryServiceBindings ?? {}),
			...localBindingShimServiceConfig.serviceBindings,
			...extraBindings
		})

	const sendEmailConfig = buildSendEmailConfig(bindings)
	const rateLimitsConfig = buildRateLimitsConfig(bindings)
	const versionMetadataConfig = buildVersionMetadataConfig(bindings)
	const workerLoadersConfig = buildWorkerLoadersConfig(bindings)
	const mtlsCertificatesConfig = buildMtlsCertificatesConfig(bindings)
	const dispatchNamespacesConfig = buildDispatchNamespacesConfig(bindings)
	const workflowsConfig = buildWorkflowsConfig(bindings)
	const pipelinesConfig = buildPipelinesConfig(bindings)
	const hyperdrivesConfig = buildHyperdrivesConfig(bindings)
	const imagesConfig = bindings.images ? undefined : buildImagesConfig(bindings)
	const mediaConfig = bindings.media ? undefined : buildMediaConfig(bindings)
	const streamConfig = buildStreamConfig(bindings)
	const flagshipConfig = buildFlagshipConfig(bindings)
	const analyticsEngineConfig = buildAnalyticsEngineConfig(bindings)
	const tailConsumersConfig = buildTailConsumersConfig(loadedConfig)
	const streamingTailConsumersConfig = buildStreamingTailConsumersConfig(loadedConfig)
	const artifactsConfig = buildArtifactsConfig(bindings)
	const aiSearchNamespacesConfig = buildAiSearchNamespacesConfig(bindings)
	const aiSearchInstancesConfig = buildAiSearchInstancesConfig(bindings)
	const localSecretServiceBindingConfig = buildLocalSecretServiceBindingConfig(loadedConfig, cwd)
	const localSecretBindingNames = new Set(localSecretServiceBindingConfig.localBindingNames)
	const secretsStoreConfig = buildSecretsStoreConfig(
		bindings,
		loadedConfig.secretsStoreId,
		localSecretBindingNames
	)

	// Local R2 presign vars ride on every worker so both the gateway (validator)
	// and worker-mode app code (URL minting) share the per-boot secret. The
	// workspace coordinator's per-app `env` (seed flags etc.) is layered on top;
	// when neither is present the result stays `undefined` so the single-app
	// path is unchanged.
	const presignVars =
		bindings.r2 && r2PresignSecret
			? {
					DEVFLARE_R2_PRESIGN_SECRET: r2PresignSecret,
					DEVFLARE_R2_PRESIGN_ORIGIN: resolveR2PresignOrigin(
						serverConfig,
						miniflareHost,
						miniflarePort
					)
				}
			: undefined
	const hasAdditional =
		additionalInjectedVars !== undefined && Object.keys(additionalInjectedVars).length > 0
	const injectedVars =
		presignVars || hasAdditional
			? { ...(presignVars ?? {}), ...(hasAdditional ? additionalInjectedVars : {}) }
			: undefined

	const workerContext: MakeMiniflareWorkerContext = {
		cwd,
		loadedConfig,
		bindings,
		sendEmailConfig,
		rateLimitsConfig,
		versionMetadataConfig,
		workerLoadersConfig,
		mtlsCertificatesConfig,
		dispatchNamespacesConfig,
		workflowsConfig,
		pipelinesConfig,
		hyperdrivesConfig,
		imagesConfig,
		mediaConfig,
		streamConfig,
		flagshipConfig,
		analyticsEngineConfig,
		tailConsumersConfig,
		streamingTailConsumersConfig,
		artifactsConfig,
		aiSearchNamespacesConfig,
		aiSearchInstancesConfig,
		secretsStoreConfig,
		localSecretServiceBindingConfig,
		queueProducers,
		injectedVars
	}

	const createWorkerConfig = (options: Parameters<typeof makeMiniflareWorker>[1]) =>
		makeMiniflareWorker(workerContext, options)

	const gatewayWorker = createWorkerConfig({
		name: 'gateway',
		script: [
			workflowEntrypointScript,
			getGatewayScript(
				loadedConfig.wsRoutes,
				debug,
				shouldRunMainWorker ? INTERNAL_APP_SERVICE_BINDING : null,
				// Miniflare 5 has no live reload; the gateway fronts the app worker, so it serves it.
				serverConfig?.liveReload === true
			)
		]
			.filter(Boolean)
			.join('\n\n'),
		serviceBindings: shouldRunMainWorker
			? createServiceBindings({
					[INTERNAL_APP_SERVICE_BINDING]: { name: appWorkerName }
				})
			: createServiceBindings()
	})
	gatewayWorker.routes = ['*']

	const hasDurableObjectBundles = !!doResult && doResult.bundles.size > 0
	const browserBindingName = getSingleBrowserBindingName(bindings.browser)
	const needsBrowserWorker = Boolean(
		browserBindingName && (hasDurableObjectBundles || shouldRunMainWorker)
	)

	const workers: any[] = []
	const durableObjects: Record<string, { className: string; scriptName: string }> = {}

	const browserShimUrl = `http://127.0.0.1:${browserShimPort}`
	const browserWorkerName = 'browser-binding'

	if (shouldRunMainWorker && mainWorkerScriptPath) {
		const mainWorkerServiceBindings = createServiceBindings(
			browserBindingName
				? {
						[browserBindingName]: { name: browserWorkerName }
					}
				: {}
		)

		const mainWorkerConfig = createWorkerConfig({
			name: appWorkerName,
			scriptPath: bundledMainWorkerScriptPath ?? mainWorkerScriptPath,
			serviceBindings: mainWorkerServiceBindings,
			// → NOTE: cron schedules are not registered here. Miniflare has no `triggers` worker
			// option: v4 silently dropped the `triggers: { crons }` this used to pass, and v5 rejects
			// it, so dropping it keeps local behaviour unchanged. Registering them would be
			// `cronTriggers` — a behaviour change to make deliberately, not as part of an upgrade.
			queueConsumers
		})

		workers.push(mainWorkerConfig)
	}

	if (doResult) {
		const sqliteClassNames = sqliteDurableObjectClassNames(loadedConfig.migrations)

		for (const [bindingName, bundlePath] of doResult.bundles) {
			const className = doResult.classes.get(bindingName)
			if (!className) continue

			const workerName = `do-${bindingName.toLowerCase()}`
			const bindingClassNames = new Map([[bindingName, className]])

			// The `do-<binding>` worker DEFINES the namespace, so its storage
			// backend is chosen here; the gateway's and main worker's entries
			// only point at it through `scriptName`.
			const workerConfig = createWorkerConfig({
				name: workerName,
				scriptPath: bundlePath,
				durableObjects: markSqliteDurableObjects(
					localContainers
						? attachDurableObjectContainers(
								{ [bindingName]: className },
								bindingClassNames,
								pickContainerFor(localContainers.containersByClassName, className)
							)
						: { [bindingName]: className },
					bindingClassNames,
					sqliteClassNames
				),
				serviceBindings: createServiceBindings(
					browserBindingName
						? {
								[browserBindingName]: { name: browserWorkerName }
							}
						: {}
				)
			})

			if (browserBindingName) {
				logger?.debug(
					`DO ${workerName} has browser service binding: ${browserBindingName} → ${browserWorkerName}`
				)
			}

			logger?.debug(`DO ${workerName} config:`, JSON.stringify(workerConfig, null, 2))
			workers.push(workerConfig)

			durableObjects[bindingName] = {
				className,
				scriptName: workerName
			}
		}
	}

	if (needsBrowserWorker) {
		const browserWorker = createWorkerConfig({
			name: browserWorkerName,
			script: getBrowserBindingScript(browserShimUrl, debug)
		})
		workers.push(browserWorker)
		logger?.info(`Browser binding worker configured: ${browserBindingName} → ${browserShimUrl}`)
	}

	if (Object.keys(durableObjects).length > 0) {
		gatewayWorker.durableObjects = durableObjects

		if (shouldRunMainWorker) {
			const mainWorker = workers.find((worker) => worker.name === appWorkerName)
			if (mainWorker) {
				mainWorker.durableObjects = durableObjects
			}
		}
	}

	if (localContainers) {
		assertEveryContainerHasAWorker(localContainers, doResult)
	}
	// One engine serves this worker's containers and its referenced workers'.
	const containerEngine =
		localContainers?.containerEngine ?? serviceBindingResolution?.containerEngine

	return {
		...sharedOptions,
		...(containerEngine && { containerEngine }),
		workers: [
			gatewayWorker,
			...workers,
			...(serviceBindingResolution?.workers ?? []),
			...localSecretServiceBindingConfig.workers,
			...localBindingShimServiceConfig.workers
		]
	}
}

/**
 * Narrow the prepared containers to the one class a Durable Object worker
 * defines, so attaching never reports another worker's class as unattached.
 *
 * @param containersByClassName - Every prepared container option.
 * @param className - The class this worker defines.
 * @returns A map holding that class's option, or an empty map.
 */
function pickContainerFor(
	containersByClassName: Map<string, MiniflareDurableObjectContainerOption>,
	className: string
): Map<string, MiniflareDurableObjectContainerOption> {
	const container = containersByClassName.get(className)
	return container === undefined ? new Map() : new Map([[className, container]])
}

/**
 * Refuse a container whose class no Durable Object worker defines, which
 * would otherwise leave its `ctx.container` silently undefined.
 *
 * @param localContainers - The prepared containers.
 * @param doResult - The bundled Durable Objects.
 * @throws When a container's class has no bundled Durable Object, naming any
 *   bundle error that caused it.
 */
function assertEveryContainerHasAWorker(
	localContainers: PreparedLocalDurableObjectContainers,
	doResult: DOBundleResult | null
): void {
	const bundledClasses = new Set(doResult?.classes.values() ?? [])
	const missing = [...localContainers.containersByClassName.keys()].filter(
		(className) => !bundledClasses.has(className)
	)
	if (missing.length > 0) {
		// A class whose module failed to bundle is missing too; name that cause
		// first, or the message would send the reader looking at the config.
		const bundleErrors = doResult?.errors.map((error) => error.message) ?? []
		const cause =
			bundleErrors.length > 0
				? ` Durable Object bundling failed: ${bundleErrors.join('; ')}`
				: ' No Durable Object in files.durableObjects defines that class.'
		throw new Error(
			`durable_object containers name ${missing.map((name) => `"${name}"`).join(', ')}, but no bundled Durable Object serves it.${cause}`
		)
	}
}
