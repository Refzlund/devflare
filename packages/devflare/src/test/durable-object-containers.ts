/*
	──────────────────────────────────────────────
	   Local Durable Object-managed containers
	──────────────────────────────────────────────
	Runs `durable_object` scheduling-policy containers locally the way
	`wrangler dev` does: each named image is built (or pulled) with Docker or
	Podman, then attached to its Durable Object in Miniflare, so workerd backs
	`ctx.container` — `start()`, `images`, `enableInternet`, and the outbound
	intercepts — with a real local container.

	→ The plan (which images, under which tags) is pure; only
	  prepareLocalDurableObjectContainers() runs the engine.
	→ GOTCHA: workerd cannot reach a Windows named pipe. With the container
	  option set, every Durable Object construction fails with
	  `getaddrinfo(): DNS lookup failed. host = //./pipe/docker_engine`
	  (measured, Miniflare 5.20261006.1-alpha on Windows 11). Wrangler refuses
	  Windows for the same reason, so this module refuses it too and points at WSL.
	→ GOTCHA: workerd needs Miniflare's egress interceptor sidecar image for
	  `enableInternet` and the `interceptOutbound*` rules. Wrangler pulls it
	  before every dev session; so does this module. Its name mirrors
	  Miniflare's private constant, and a unit test pins the two together.
*/

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import {
	type DevflareConfig,
	type DurableObjectPolicyContainerConfig,
	isDurableObjectPolicyContainer,
	normalizeDOBinding
} from '../config'
import {
	type ContainerCommandResult,
	type ContainerCommandRunner,
	type ContainerEngineName,
	type ContainerEnginePreference,
	detectContainerEngine,
	realContainerCommandRunner
} from './containers'

/**
 * Miniflare's default egress interceptor image
 * (`DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE`, not exported by Miniflare).
 * `MINIFLARE_CONTAINER_EGRESS_IMAGE` overrides it, for Miniflare and here alike.
 */
export const DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE =
	'cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8'

/**
 * The platform every Cloudflare container runs on. Wrangler builds and pulls
 * local images for it too, so a local run exercises the deployed binary.
 */
const CONTAINER_PLATFORM = 'linux/amd64'

/** How long one image build or pull may take before it is reported as failed. */
const IMAGE_PREPARATION_TIMEOUT_MS = 15 * 60_000

/** The environment flag that turns local Durable Object containers off. */
export const ENABLE_CONTAINERS_ENV = 'DEVFLARE_ENABLE_CONTAINERS'

/** Where one named image comes from. */
export type LocalContainerImageSource =
	| {
			/** Built from a Dockerfile on disk. */
			kind: 'dockerfile'
			/** Absolute path to the Dockerfile. */
			dockerfile: string
			/** Absolute build context directory. */
			buildContext: string
			/** Build-time variables, passed as `--build-arg`. */
			buildVars?: Record<string, string>
	  }
	| {
			/** A prebuilt image reference, used when present locally and pulled otherwise. */
			kind: 'registry'
			/** The configured reference. */
			image: string
	  }

/** One named image of a Durable Object-managed container, ready to prepare. */
export interface LocalContainerImage {
	/** The key under `images`, and so under `ctx.container.images`. */
	name: string
	/** The local tag workerd starts, which `ctx.container.images.<name>` resolves to. */
	tag: string
	/** How the tag is produced. */
	source: LocalContainerImageSource
}

/** One Durable Object class whose container runs locally. */
export interface LocalDurableObjectContainer {
	/** The Durable Object class the container is attached to. */
	className: string
	/** Its named images; empty when it starts only Cloudflare-managed images. */
	images: LocalContainerImage[]
}

/** The `container` option Miniflare takes on a Durable Object namespace. */
export interface MiniflareDurableObjectContainerOption {
	/** Named images, each mapped to the local tag workerd starts. */
	images?: Array<{ name: string; image: string }>
}

/** Miniflare's shared `containerEngine` option. */
export interface MiniflareContainerEngineOption {
	/** The local Docker-compatible engine workerd drives. */
	localDocker: {
		/** The engine's API socket, as a `unix://` URL. */
		socketPath: string
	}
}

/** What a local run needs to give its Durable Objects real containers. */
export interface PreparedLocalDurableObjectContainers {
	/** The engine that built the images and that workerd will drive. */
	engine: ContainerEngineName
	/** Miniflare's shared `containerEngine` option. */
	containerEngine: MiniflareContainerEngineOption
	/** The per-class `container` option, keyed by Durable Object class name. */
	containersByClassName: Map<string, MiniflareDurableObjectContainerOption>
}

/** Options for {@link prepareLocalDurableObjectContainers}. */
export interface PrepareLocalDurableObjectContainersOptions {
	/** The resolved devflare config; only its `containers` are read. */
	config: Pick<DevflareConfig, 'containers'>
	/** The directory the config's paths are relative to. */
	configDir: string
	/** Process environment to read the opt-out and engine overrides from. */
	env?: Record<string, string | undefined>
	/** Which engine to use. @default 'auto' (Docker, then Podman) */
	engine?: ContainerEnginePreference
	/** Command runner; tests replace it. */
	runner?: ContainerCommandRunner
	/** Host platform; tests replace it. @default process.platform */
	platform?: NodeJS.Platform
	/** Progress messages, one per image. */
	onProgress?: (message: string) => void
}

/**
 * List the config's Durable Object-managed containers with the local tag of
 * every named image. Pure.
 *
 * @param config - The resolved devflare config.
 * @param configDir - The directory the config's paths are relative to.
 * @returns One entry per `durable_object` policy container, in config order.
 * @throws When two entries attach a container to the same class.
 */
export function planLocalDurableObjectContainers(
	config: Pick<DevflareConfig, 'containers'>,
	configDir: string
): LocalDurableObjectContainer[] {
	const containers = (config.containers ?? []).filter(isDurableObjectPolicyContainer)
	const seen = new Set<string>()

	return containers.map((container) => {
		if (seen.has(container.className)) {
			throw new Error(
				`Durable Object class "${container.className}" has more than one durable_object container entry; a Durable Object has one container.`
			)
		}
		seen.add(container.className)

		return {
			className: container.className,
			images: planContainerImages(container, configDir)
		}
	})
}

/**
 * Resolve one container's named images to local tags and absolute paths.
 *
 * @param container - A Durable Object-managed container entry.
 * @param configDir - The directory its paths are relative to.
 * @returns Its images, in config order.
 */
function planContainerImages(
	container: DurableObjectPolicyContainerConfig,
	configDir: string
): LocalContainerImage[] {
	return Object.entries(container.images ?? {}).map(([name, image]) => {
		const tag = localContainerImageTag(configDir, container.className, name)
		if ('dockerfile' in image) {
			const dockerfile = resolve(configDir, image.dockerfile)
			return {
				name,
				tag,
				source: {
					kind: 'dockerfile',
					dockerfile,
					buildContext: image.buildContext
						? resolve(configDir, image.buildContext)
						: resolve(dockerfile, '..'),
					...(image.buildVars && { buildVars: image.buildVars })
				}
			}
		}

		return { name, tag, source: { kind: 'registry', image: image.image } }
	})
}

/**
 * The local tag for one named image. Stable per project, class and image, so
 * a rebuild replaces the previous tag instead of accumulating new ones, and
 * two projects with the same class names cannot overwrite each other's images.
 *
 * @param configDir - The project the image belongs to.
 * @param className - The Durable Object class.
 * @param imageName - The key under `images`.
 * @returns A lowercase Docker tag under the `devflare-dev/` repository prefix.
 */
export function localContainerImageTag(
	configDir: string,
	className: string,
	imageName: string
): string {
	const hash = createHash('sha256')
		.update(`${resolve(configDir)}\0${className}\0${imageName}`)
		.digest('hex')
		.slice(0, 12)
	return `devflare-dev/${toTagSlug(className)}-${toTagSlug(imageName)}:${hash}`
}

/**
 * Lowercase a name into the characters a Docker repository path allows.
 *
 * @param value - A class or image name.
 * @returns The slug, or `image` when nothing usable is left.
 */
function toTagSlug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'image'
	)
}

/**
 * The Miniflare `container` option for one planned container. Pure.
 *
 * @param container - One planned Durable Object container.
 * @returns `{ images }` mapping each name to its local tag, or `{}` when it has
 *   no named images (the option still marks the namespace as container-backed).
 */
export function toMiniflareContainerOption(
	container: LocalDurableObjectContainer
): MiniflareDurableObjectContainerOption {
	if (container.images.length === 0) {
		return {}
	}
	return { images: container.images.map(({ name, tag }) => ({ name, image: tag })) }
}

/**
 * Whether local Durable Object containers were turned off with
 * `DEVFLARE_ENABLE_CONTAINERS=0` (or `false`/`no`), the counterpart of
 * Wrangler's `--enable-containers=false`.
 *
 * @param env - Process environment.
 * @returns `true` when the flag is set to a false value.
 */
export function areLocalContainersDisabled(env: Record<string, string | undefined>): boolean {
	const value = env[ENABLE_CONTAINERS_ENV]?.trim().toLowerCase()
	return value === '0' || value === 'false' || value === 'no'
}

/**
 * Build or pull every named image of the config's Durable Object-managed
 * containers, pull Miniflare's egress interceptor image when it is missing,
 * and return the Miniflare options that attach the containers.
 *
 * Side effects: runs `docker`/`podman` commands (`info`, `build`, `image
 * inspect`, `pull`, `tag`, `context inspect`), which can download images.
 *
 * @param options - The config, its directory, and the overrides tests use.
 * @returns `null` when the config has no Durable Object-managed container, or
 *   when `DEVFLARE_ENABLE_CONTAINERS=0` turned them off (the objects then run
 *   with no `ctx.container`, as under Wrangler's `--enable-containers=false`).
 * @throws On Windows, when no engine answers, or when an image cannot be built
 *   or pulled — each message names the remedy.
 */
export async function prepareLocalDurableObjectContainers(
	options: PrepareLocalDurableObjectContainersOptions
): Promise<PreparedLocalDurableObjectContainers | null> {
	const env = options.env ?? process.env
	const plan = planLocalDurableObjectContainers(options.config, options.configDir)
	if (plan.length === 0 || areLocalContainersDisabled(env)) {
		return null
	}

	const classNames = plan.map((container) => container.className).join(', ')
	if ((options.platform ?? process.platform) === 'win32') {
		throw new Error(
			`Local Durable Object containers (${classNames}) cannot run on Windows: workerd cannot reach the Docker engine's named pipe. Run devflare inside WSL, or set ${ENABLE_CONTAINERS_ENV}=0 to start without containers (ctx.container is then undefined).`
		)
	}

	const runner = options.runner ?? realContainerCommandRunner
	const status = await detectContainerEngine({ engine: options.engine, runner })
	if (!status.available) {
		throw new Error(
			`Local Durable Object containers (${classNames}) need a running Docker or Podman engine: ${status.reason}. Start one, or set ${ENABLE_CONTAINERS_ENV}=0 to start without containers.`
		)
	}

	const engine = status.engine
	for (const container of plan) {
		for (const image of container.images) {
			options.onProgress?.(`Preparing container image ${container.className}.${image.name}`)
			await prepareImage(engine, runner, image)
		}
	}
	await ensureEgressInterceptorImage(engine, runner, env)

	return {
		engine,
		containerEngine: {
			localDocker: {
				socketPath: await resolveEngineSocket(engine, runner, env, options.platform)
			}
		},
		containersByClassName: new Map(
			plan.map((container) => [container.className, toMiniflareContainerOption(container)])
		)
	}
}

/**
 * Produce one image's local tag: build its Dockerfile, or reuse or pull its
 * registry reference and tag it.
 *
 * @param engine - The engine to run.
 * @param runner - Command runner.
 * @param image - The planned image.
 * @throws When the build, the pull or the tag fails.
 */
async function prepareImage(
	engine: ContainerEngineName,
	runner: ContainerCommandRunner,
	image: LocalContainerImage
): Promise<void> {
	if (image.source.kind === 'dockerfile') {
		const buildArgs = Object.entries(image.source.buildVars ?? {}).flatMap(([key, value]) => [
			'--build-arg',
			`${key}=${value}`
		])
		await runOrThrow(
			runner,
			engine,
			[
				'build',
				// Wrangler's own flags: `--load` puts the image in the engine's store
				// even under a buildx `docker-container` builder, which otherwise
				// keeps it in the build cache where workerd cannot start it.
				...(engine === 'docker' ? ['--load', '--provenance=false'] : []),
				'--platform',
				CONTAINER_PLATFORM,
				'-t',
				image.tag,
				'-f',
				image.source.dockerfile,
				...buildArgs,
				image.source.buildContext
			],
			`build container image "${image.name}" from ${image.source.dockerfile}`
		)
		return
	}

	const reference = image.source.image
	const inspect = await runner.exec(engine, ['image', 'inspect', reference])
	if (inspect.exitCode !== 0) {
		await runOrThrow(
			runner,
			engine,
			['pull', '--platform', CONTAINER_PLATFORM, reference],
			`pull container image "${image.name}" (${reference}); a Cloudflare registry image needs \`docker login registry.cloudflare.com\` first`
		)
	}
	await runOrThrow(
		runner,
		engine,
		['tag', reference, image.tag],
		`tag ${reference} as ${image.tag}`
	)
}

/**
 * Pull the egress interceptor sidecar unless it is already present.
 *
 * @param engine - The engine to run.
 * @param runner - Command runner.
 * @param env - Process environment, for `MINIFLARE_CONTAINER_EGRESS_IMAGE`.
 * @throws When the image is missing and the pull fails.
 */
async function ensureEgressInterceptorImage(
	engine: ContainerEngineName,
	runner: ContainerCommandRunner,
	env: Record<string, string | undefined>
): Promise<void> {
	const image = env.MINIFLARE_CONTAINER_EGRESS_IMAGE ?? DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE
	const inspect = await runner.exec(engine, ['image', 'inspect', image])
	if (inspect.exitCode === 0) {
		return
	}

	const platform = env.MINIFLARE_CONTAINER_EGRESS_IMAGE_PLATFORM
	await runOrThrow(
		runner,
		engine,
		['pull', image, ...(platform ? ['--platform', platform] : [])],
		`pull the container egress interceptor image ${image}, which enableInternet and the outbound intercepts need`
	)
}

/**
 * Find the engine's API socket for workerd, in Wrangler's order: an explicit
 * `WRANGLER_DOCKER_HOST` or `DOCKER_HOST`, then the engine's own answer
 * (Docker's current context; Podman's host-side socket), then Docker's default.
 *
 * → GOTCHA: on macOS Podman runs in a VM, and `podman info` reports the
 *   socket's path inside it, which the host cannot open; the machine's
 *   connection info names the host-side socket. Neither Podman branch has run
 *   against a real Podman; only Docker on Linux is engine-tested.
 *
 * @param engine - The engine that answered.
 * @param runner - Command runner.
 * @param env - Process environment.
 * @param platform - Host platform. @default process.platform
 * @returns A socket URL such as `unix:///var/run/docker.sock`.
 */
export async function resolveEngineSocket(
	engine: ContainerEngineName,
	runner: ContainerCommandRunner,
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform = process.platform
): Promise<string> {
	const explicit = env.WRANGLER_DOCKER_HOST ?? env.DOCKER_HOST
	if (explicit) {
		return toSocketUrl(explicit)
	}

	const query =
		engine === 'docker'
			? ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']
			: platform === 'darwin'
				? ['machine', 'inspect', '--format', '{{.ConnectionInfo.PodmanSocket.Path}}']
				: ['info', '--format', '{{.Host.RemoteSocket.Path}}']
	const answer = await runner.exec(engine, query)
	const socket = answer.exitCode === 0 ? answer.stdout.trim() : ''

	return socket ? toSocketUrl(socket) : 'unix:///var/run/docker.sock'
}

/**
 * Give a bare socket path the `unix://` scheme workerd expects.
 *
 * @param value - A socket path or URL.
 * @returns The URL form.
 */
function toSocketUrl(value: string): string {
	return value.startsWith('/') ? `unix://${value}` : value
}

/**
 * Run an engine command and throw a readable error when it fails.
 *
 * @param runner - Command runner.
 * @param engine - The engine to run.
 * @param args - Its arguments.
 * @param action - What the command does, for the error message.
 * @throws When the command exits non-zero.
 */
async function runOrThrow(
	runner: ContainerCommandRunner,
	engine: ContainerEngineName,
	args: string[],
	action: string
): Promise<ContainerCommandResult> {
	const result = await runner.exec(engine, args, { timeoutMs: IMAGE_PREPARATION_TIMEOUT_MS })
	if (result.exitCode !== 0) {
		const detail = (result.stderr || result.stdout || `exit code ${result.exitCode}`).trim()
		throw new Error(`Could not ${action}: ${detail}`)
	}
	return result
}

/** A Miniflare Durable Object namespace entry: a class name, or its object form. */
export type MiniflareDurableObjectEntry =
	| string
	| {
			/** The class workerd instantiates. */
			className: string
			/** The worker that exports the class, when it is not this one. */
			scriptName?: string
			/** SQLite-backed storage, which a container-attached class requires. */
			useSQLite?: boolean
			/** The container workerd attaches to every object of the class. */
			container?: MiniflareDurableObjectContainerOption
	  }

/**
 * Attach the prepared containers to the Durable Object namespaces that serve
 * their classes. Pure: returns a new map and leaves the input alone.
 *
 * @param durableObjects - Miniflare namespaces keyed by binding name.
 * @param bindingClassNames - The configured class behind each binding name. A
 *   namespace may run a generated wrapper class, so the configured class is
 *   what a container entry is matched against.
 * @param containersByClassName - The prepared `container` options.
 * @returns The namespaces, with each container-backed one in object form
 *   carrying `useSQLite: true` (Cloudflare requires SQLite storage for a
 *   container-attached class) and its `container` option.
 * @throws When a container names a class no namespace in this worker serves,
 *   which would otherwise leave `ctx.container` silently undefined.
 */
export function attachDurableObjectContainers(
	durableObjects: Record<string, MiniflareDurableObjectEntry>,
	bindingClassNames: Map<string, string>,
	containersByClassName: Map<string, MiniflareDurableObjectContainerOption>
): Record<string, MiniflareDurableObjectEntry> {
	const attached = new Set<string>()
	const result: Record<string, MiniflareDurableObjectEntry> = {}

	for (const [bindingName, entry] of Object.entries(durableObjects)) {
		const configuredClassName = bindingClassNames.get(bindingName)
		const container =
			configuredClassName === undefined ? undefined : containersByClassName.get(configuredClassName)
		if (container === undefined || configuredClassName === undefined) {
			result[bindingName] = entry
			continue
		}

		attached.add(configuredClassName)
		const objectEntry = typeof entry === 'string' ? { className: entry } : entry
		result[bindingName] = { ...objectEntry, useSQLite: true, container }
	}

	const unattached = [...containersByClassName.keys()].filter(
		(className) => !attached.has(className)
	)
	if (unattached.length > 0) {
		throw new Error(
			`durable_object containers name ${unattached.map((name) => `"${name}"`).join(', ')}, but no Durable Object binding in this worker serves that class. Add a bindings.durableObjects entry for that class to this config: a container is declared by the worker that defines its Durable Object class.`
		)
	}

	return result
}

/**
 * The configured class behind each Durable Object binding, skipping
 * unresolved `ref()` bindings. Pure.
 *
 * @param config - The resolved devflare config.
 * @returns Binding name → class name.
 */
export function getDurableObjectBindingClassNames(config: DevflareConfig): Map<string, string> {
	const classNames = new Map<string, string>()
	for (const [bindingName, binding] of Object.entries(config.bindings?.durableObjects ?? {})) {
		const normalized = normalizeDOBinding(binding)
		if (normalized.__ref) continue
		classNames.set(bindingName, normalized.className)
	}
	return classNames
}

/**
 * Find the `WorkerEntrypoint` classes a module exports, the targets a
 * container's outbound intercepts reach through `ctx.exports`.
 *
 * @param code - Module source.
 * @returns The exported class names, in source order.
 */
export function findExportedWorkerEntrypoints(code: string): string[] {
	const entrypointPattern = /export\s+class\s+(\w+)\s+extends\s+WorkerEntrypoint\b/g
	return [...code.matchAll(entrypointPattern)].map((match) => match[1])
}
