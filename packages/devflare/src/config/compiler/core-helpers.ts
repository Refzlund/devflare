import {
	type ContainerConfig,
	type DevflareConfig,
	type DurableObjectPolicyContainerConfig,
	isDurableObjectPolicyContainer
} from '../schema'
import type { WranglerConfig } from './types'

type WranglerContainer = NonNullable<WranglerConfig['containers']>[number]

export function compileWranglerMigrations(
	migrations: NonNullable<DevflareConfig['migrations']>
): NonNullable<WranglerConfig['migrations']> {
	return migrations.map((migration) => ({
		tag: migration.tag,
		...(migration.new_classes && { new_classes: migration.new_classes }),
		...(migration.renamed_classes && {
			renamed_classes: migration.renamed_classes.map((renamedClass) => ({
				from: renamedClass.from,
				to: renamedClass.to
			}))
		}),
		...(migration.deleted_classes && { deleted_classes: migration.deleted_classes }),
		...(migration.new_sqlite_classes && { new_sqlite_classes: migration.new_sqlite_classes })
	}))
}

export function compileModuleOptions(config: DevflareConfig, result: WranglerConfig): void {
	if (config.rules && config.rules.length > 0) {
		result.rules = config.rules
	}

	if (config.findAdditionalModules !== undefined) {
		result.find_additional_modules = config.findAdditionalModules
	}

	if (config.baseDir) {
		result.base_dir = config.baseDir
	}

	if (config.preserveFileNames !== undefined) {
		result.preserve_file_names = config.preserveFileNames
	}

	if (config.logpush !== undefined) {
		result.logpush = config.logpush
	}

	if (config.uploadSourceMaps !== undefined) {
		result.upload_source_maps = config.uploadSourceMaps
	}

	if (config.keepVars !== undefined) {
		result.keep_vars = config.keepVars
	}
}

/**
 * Compile the `containers` array to Wrangler's top-level `containers`.
 *
 * Writes `result.containers` when the config declares any container, and
 * leaves it untouched otherwise.
 *
 * @param config - The resolved devflare config.
 * @param result - The Wrangler config being built; mutated in place.
 */
export function compileContainers(config: DevflareConfig, result: WranglerConfig): void {
	if (!config.containers || config.containers.length === 0) {
		return
	}

	result.containers = config.containers.map(compileContainer)
}

/**
 * Compile one container entry, by its scheduling policy.
 *
 * @param container - One parsed container entry.
 * @returns The snake_case Wrangler entry. A `durable_object` entry carries
 *   `scheduling_policy` and its named `images`; a `default` entry carries
 *   `scheduling_policy` only when the config spelled it, so configs written
 *   before the policy existed compile byte-for-byte as before.
 */
function compileContainer(container: ContainerConfig): WranglerContainer {
	if (isDurableObjectPolicyContainer(container)) {
		return compileDurableObjectPolicyContainer(container)
	}

	return {
		class_name: container.className,
		...(container.schedulingPolicy && { scheduling_policy: container.schedulingPolicy }),
		image: container.image,
		...(container.maxInstances !== undefined && { max_instances: container.maxInstances }),
		...(container.instanceType && { instance_type: container.instanceType }),
		...(container.name && { name: container.name }),
		...(container.imageBuildContext && { image_build_context: container.imageBuildContext }),
		...(container.imageVars && { image_vars: container.imageVars }),
		...(container.rolloutActiveGracePeriod !== undefined && {
			rollout_active_grace_period: container.rolloutActiveGracePeriod
		}),
		...(container.rolloutStepPercentage !== undefined && {
			rollout_step_percentage: container.rolloutStepPercentage
		})
	}
}

/**
 * Compile a `durable_object` policy entry to the only fields Wrangler accepts
 * for it: `class_name`, `scheduling_policy`, `name` and `images`.
 *
 * @param container - A Durable Object-managed container entry.
 * @returns Its Wrangler entry, with each named image in snake_case.
 */
function compileDurableObjectPolicyContainer(
	container: DurableObjectPolicyContainerConfig
): WranglerContainer {
	return {
		class_name: container.className,
		scheduling_policy: 'durable_object',
		...(container.name && { name: container.name }),
		...(container.images && {
			images: Object.fromEntries(
				Object.entries(container.images).map(([imageName, image]) => [
					imageName,
					'dockerfile' in image
						? {
								dockerfile: image.dockerfile,
								...(image.buildContext && { build_context: image.buildContext }),
								...(image.buildVars && { build_vars: image.buildVars })
							}
						: { image: image.image }
				])
			)
		})
	}
}
