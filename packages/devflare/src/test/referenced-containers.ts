// =============================================================================
// Referenced workers' durable_object containers
// =============================================================================
// When a test or `devflare dev` reaches a worker it only references, that
// worker's Durable Objects run in a host devflare builds for it. This module
// decides what happens to the containers its config attaches to them.
// =============================================================================

import { readFileSync } from 'node:fs'
import type { DevflareConfigInput } from '../config'
import { containersConfigSchema } from '../config/schema-runtime'
import type { DurableObjectClassToBundle } from './durable-object-bundle'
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

/** What a referenced worker's Durable Object host needs for its containers. */
export interface ReferencedContainerSetup {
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
export async function prepareReferencedContainers(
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
