/*
	──────────────────────────────────────────────
	   Containers config — authoring types
	──────────────────────────────────────────────
	The `containers` entries, under the `default` scheduling policy or the
	`durable_object` one. Mirrors containerConfigSchema in schema-runtime.ts.
*/

/**
 * Cloudflare Container configuration: one application, under the `default`
 * scheduling policy or the `durable_object` one.
 */
export type ContainerConfigInput =
	| DefaultPolicyContainerConfigInput
	| DurableObjectPolicyContainerConfigInput

/**
 * A named image Wrangler builds from a Dockerfile for a Durable
 * Object-managed container.
 */
export interface DurableObjectContainerDockerfileImageInput {
	/**
	 * Path to the Dockerfile, relative to the devflare config. Local runs build
	 * it with Docker or Podman for `linux/amd64`; `wrangler deploy` builds and
	 * pushes it.
	 *
	 * @example
	 * ```ts
	 * dockerfile: './container/Dockerfile'
	 * ```
	 */
	dockerfile: string

	/**
	 * Build context, relative to the devflare config.
	 *
	 * @default The Dockerfile's directory.
	 */
	buildContext?: string

	/**
	 * Variables available to the image only while it is being built.
	 *
	 * @default No build variables.
	 */
	buildVars?: Record<string, string>
}

/**
 * A named image that already lives in the account's managed registry.
 */
export interface DurableObjectContainerRegistryImageInput {
	/**
	 * Digest-pinned image in the Cloudflare managed registry, in the form
	 * `registry.cloudflare.com/<account-id>/<repository>@sha256:<digest>`.
	 * Local runs use it when it is already present locally, and otherwise pull
	 * it, which needs `docker login registry.cloudflare.com`.
	 */
	image: string
}

/**
 * A Container application under the `durable_object` scheduling policy
 * (Cloudflare public beta). The Durable Object chooses the image and instance
 * size each time it calls `ctx.container.start()`, so this entry names only
 * the class and the images the object may start.
 *
 * The Durable Object class must use SQLite storage (list it in a migration's
 * `new_sqlite_classes`).
 *
 * @example
 * ```ts
 * containers: [
 *   {
 *     className: 'Builder',
 *     schedulingPolicy: 'durable_object',
 *     images: { base: { dockerfile: './container/Dockerfile' } }
 *   }
 * ]
 * ```
 */
export interface DurableObjectPolicyContainerConfigInput {
	/**
	 * The Durable Object class the container is attached to.
	 */
	className: string

	/**
	 * Selects the `durable_object` scheduling policy. Cloudflare makes the
	 * policy immutable per application.
	 */
	schedulingPolicy: 'durable_object'

	/**
	 * Container application name.
	 *
	 * @default Wrangler derives `<worker>-<class>` from the Worker name.
	 */
	name?: string

	/**
	 * Named images exposed to the Durable Object as `ctx.container.images`.
	 * Each key becomes a property; pass its value as `start({ image })`.
	 * Between 1 and 100 entries when present, names of 1 to 128 characters.
	 *
	 * @default No named images; start the Cloudflare-managed
	 * `cloudflare/debian-trixie` image instead.
	 */
	images?: Record<
		string,
		DurableObjectContainerDockerfileImageInput | DurableObjectContainerRegistryImageInput
	>
}

/**
 * A Container application under the `default` scheduling policy, which
 * Cloudflare has deprecated in favour of `durable_object`. Omitting
 * `schedulingPolicy` selects it.
 */
export interface DefaultPolicyContainerConfigInput {
	/**
	 * Selects the `default` scheduling policy explicitly.
	 *
	 * @default 'default'
	 */
	schedulingPolicy?: 'default'

	/**
	 * Container class name exported by the Worker.
	 *
	 * @example
	 * ```ts
	 * className: 'RendererContainer'
	 * ```
	 */
	className: string

	/**
	 * Container image reference or build target.
	 *
	 * @example
	 * ```ts
	 * image: './Dockerfile'
	 * ```
	 */
	image: string

	/**
	 * Maximum number of container instances.
	 *
	 * @default Cloudflare Containers default behavior.
	 *
	 * @example
	 * ```ts
	 * maxInstances: 3
	 * ```
	 */
	maxInstances?: number

	/**
	 * Container instance type.
	 *
	 * @default Cloudflare Containers default behavior.
	 *
	 * @example
	 * ```ts
	 * instanceType: 'standard'
	 * ```
	 */
	instanceType?: string

	/**
	 * Optional generated container name.
	 *
	 * @default Devflare derives the name from the class when possible.
	 *
	 * @example
	 * ```ts
	 * name: 'renderer'
	 * ```
	 */
	name?: string

	/**
	 * Docker build context.
	 *
	 * @default Container image path default.
	 *
	 * @example
	 * ```ts
	 * imageBuildContext: './containers/renderer'
	 * ```
	 */
	imageBuildContext?: string

	/**
	 * Build-time variables for the container image.
	 *
	 * @default No image variables.
	 *
	 * @example
	 * ```ts
	 * imageVars: { NODE_ENV: 'production' }
	 * ```
	 */
	imageVars?: Record<string, string>

	/**
	 * Active grace period in seconds during rollout.
	 *
	 * @default Cloudflare Containers default behavior.
	 *
	 * @example
	 * ```ts
	 * rolloutActiveGracePeriod: 60
	 * ```
	 */
	rolloutActiveGracePeriod?: number

	/**
	 * Rollout step percentage or step percentages.
	 *
	 * @default Cloudflare Containers default behavior.
	 *
	 * @example
	 * ```ts
	 * rolloutStepPercentage: [10, 50, 100]
	 * ```
	 */
	rolloutStepPercentage?: number | number[]
}
