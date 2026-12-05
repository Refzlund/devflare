// =============================================================================
// Referenced workers' durable_object containers: what each mode does
// =============================================================================
// Attaching needs a container engine, so the attach path itself is graded by
// the integration tests under tests/integration/{test-context,dev-server}/
// referenced-durable-object-container*.test.ts. These cases grade what needs
// no engine: `refuse` throws, `ignore` and a turned-off attach leave the
// namespaces plain, and a referenced worker without containers is unaffected.
//
// The last block grades the other per-class storage choice a referenced host
// makes: a class the referenced worker's migrations leave SQLite-backed is
// hosted with `useSQLite`, through either path, with or without containers.
// =============================================================================

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RefResult } from '../../../src/config/ref'
import type { DevflareConfig } from '../../../src/config/schema'
import { ENABLE_CONTAINERS_ENV } from '../../../src/test/durable-object-containers'
import {
	clearBundleCache,
	type ReferencedContainerMode,
	resolveDOBindings,
	resolveServiceBindingsFor
} from '../../../src/test/resolve-service-bindings'

const tempDirs: string[] = []
const savedEnableContainers = process.env[ENABLE_CONTAINERS_ENV]

beforeEach(() => {
	clearBundleCache()
	delete process.env[ENABLE_CONTAINERS_ENV]
})

afterEach(() => {
	if (savedEnableContainers === undefined) delete process.env[ENABLE_CONTAINERS_ENV]
	else process.env[ENABLE_CONTAINERS_ENV] = savedEnableContainers
})

afterAll(async () => {
	for (const tempDir of tempDirs) {
		await rm(tempDir, { recursive: true, force: true })
	}
})

/**
 * A ref that is already resolved, as `loadConfig` leaves one.
 *
 * @param config - The referenced worker's config.
 * @param configPath - Its path, relative to the referencing config's directory.
 * @returns The ref.
 */
function resolvedRef(config: DevflareConfig, configPath: string): RefResult {
	const resolved = { name: config.name, config, configPath }
	return {
		get name() {
			return resolved.name
		},
		get config() {
			return resolved.config
		},
		get configPath() {
			return resolved.configPath
		},
		get BUILDER() {
			return { className: 'Builder', scriptName: config.name, __ref: this }
		},
		__import: async () => ({ default: config }),
		async resolve() {
			return resolved
		}
	} as unknown as RefResult
}

/**
 * Write a referenced builder: a named entrypoint, a `Builder` Durable Object
 * whose module also exports an intercept target, and, unless `withContainers`
 * is false, a durable_object container on `Builder`.
 *
 * @param withContainers - Whether the config declares the container.
 * @param migrations - The builder's `migrations`; none when absent.
 * @returns The referencing project's directory and the builder's ref.
 */
async function writeBuilder(
	withContainers = true,
	migrations?: DevflareConfig['migrations']
): Promise<{ projectDir: string; ref: RefResult }> {
	const projectDir = await mkdtemp(join(tmpdir(), 'devflare-ref-containers-'))
	tempDirs.push(projectDir)
	const builderDir = join(projectDir, 'builder')
	await mkdir(join(builderDir, 'src'), { recursive: true })
	await writeFile(
		join(builderDir, 'src', 'ep.builder.ts'),
		"import { WorkerEntrypoint } from 'cloudflare:workers'\n\nexport class BuilderEntrypoint extends WorkerEntrypoint {\n\tping() {\n\t\treturn 'PONG'\n\t}\n}\n"
	)
	await writeFile(
		join(builderDir, 'src', 'do.builder.ts'),
		"import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'\n\nexport class OutboundHandler extends WorkerEntrypoint {}\n\nexport class Builder extends DurableObject {\n\tping() {\n\t\treturn 'DO_PONG'\n\t}\n}\n"
	)

	const config = {
		name: 'container-builder',
		compatibilityDate: '2026-09-29',
		files: { fetch: false, entrypoints: 'src/ep.*.ts', durableObjects: 'src/do.*.ts' },
		bindings: { durableObjects: { BUILDER: 'Builder' } },
		...(migrations && { migrations }),
		...(withContainers && {
			containers: [
				{
					className: 'Builder',
					schedulingPolicy: 'durable_object',
					images: { base: { dockerfile: './container/Dockerfile' } }
				}
			]
		})
	} as unknown as DevflareConfig
	return { projectDir, ref: resolvedRef(config, './builder/devflare.config.ts') }
}

/**
 * Resolve a gateway whose service binding targets the builder.
 *
 * @param projectDir - The gateway's directory.
 * @param ref - The builder's ref.
 * @param containers - The mode under test.
 */
function resolveThroughServiceBinding(
	projectDir: string,
	ref: RefResult,
	containers: ReferencedContainerMode
): ReturnType<typeof resolveServiceBindingsFor> {
	const gateway = {
		name: 'gateway',
		compatibilityDate: '2026-09-29',
		bindings: {
			services: {
				BUILDER_SERVICE: {
					service: 'container-builder',
					entrypoint: 'BuilderEntrypoint',
					__ref: ref
				}
			}
		}
	} as unknown as DevflareConfig
	return resolveServiceBindingsFor(gateway, projectDir, { referencedEnv: 'local', containers })
}

describe('referenced durable_object containers through a service binding', () => {
	test('refuse throws, naming the worker, its class and the way to start without them', async () => {
		const { projectDir, ref } = await writeBuilder()

		const resolution = resolveThroughServiceBinding(projectDir, ref, 'refuse')

		await expect(resolution).rejects.toThrow(
			/Referenced worker "container-builder" declares durable_object containers \(Builder\)/
		)
		await expect(resolveThroughServiceBinding(projectDir, ref, 'refuse')).rejects.toThrow(
			`${ENABLE_CONTAINERS_ENV}=0`
		)
	})

	test(`refuse lets ${ENABLE_CONTAINERS_ENV}=0 through, with the namespace left plain`, async () => {
		const { projectDir, ref } = await writeBuilder()
		process.env[ENABLE_CONTAINERS_ENV] = '0'

		const result = await resolveThroughServiceBinding(projectDir, ref, 'refuse')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: 'Builder' })
		expect(result.containerEngine).toBeUndefined()
	})

	test('refuse leaves a referenced worker without containers alone', async () => {
		const { projectDir, ref } = await writeBuilder(false)

		const result = await resolveThroughServiceBinding(projectDir, ref, 'refuse')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: 'Builder' })
	})

	test('ignore neither attaches nor exports the intercept target', async () => {
		const { projectDir, ref } = await writeBuilder()

		const result = await resolveThroughServiceBinding(projectDir, ref, 'ignore')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: 'Builder' })
		expect(host?.script).not.toContain('OutboundHandler')
		expect(result.containerEngine).toBeUndefined()
	})

	// Windows refuses before any engine is asked, so there attach can be seen to
	// reach the preparation without one; elsewhere the integration tests grade it.
	test.skipIf(process.platform !== 'win32')(
		'attach prepares the containers (on Windows, refused with the WSL advice)',
		async () => {
			const { projectDir, ref } = await writeBuilder()

			await expect(resolveThroughServiceBinding(projectDir, ref, 'attach')).rejects.toThrow(
				/Local Durable Object containers \(Builder\) cannot run on Windows/
			)
		}
	)

	test(`attach with ${ENABLE_CONTAINERS_ENV}=0 starts no engine and attaches nothing`, async () => {
		const { projectDir, ref } = await writeBuilder()
		process.env[ENABLE_CONTAINERS_ENV] = '0'

		const result = await resolveThroughServiceBinding(projectDir, ref, 'attach')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: 'Builder' })
		expect(result.containerEngine).toBeUndefined()
	})
})

describe('referenced durable_object containers through a cross-worker Durable Object ref', () => {
	/**
	 * Resolve a config whose `BUILDER` is the builder's class.
	 *
	 * @param projectDir - The config's directory.
	 * @param ref - The builder's ref.
	 * @param containers - The mode under test, or none for the default.
	 */
	function resolveThroughDORef(
		projectDir: string,
		ref: RefResult,
		containers?: ReferencedContainerMode
	): ReturnType<typeof resolveDOBindings> {
		const config = {
			name: 'site',
			compatibilityDate: '2026-09-29',
			bindings: { durableObjects: { BUILDER: (ref as unknown as { BUILDER: unknown }).BUILDER } }
		} as unknown as DevflareConfig
		return resolveDOBindings(config, projectDir, containers ? { containers } : {})
	}

	test('the default leaves the hosting namespace plain', async () => {
		const { projectDir, ref } = await writeBuilder()

		const result = await resolveThroughDORef(projectDir, ref)

		expect(result.workers[0]?.durableObjects).toEqual({ BUILDER: 'Builder' })
		expect(result.crossWorkerDOBindings).toEqual({
			BUILDER: { className: 'Builder', scriptName: 'container-builder' }
		})
		expect(result.containerEngine).toBeUndefined()
	})

	test(`attach with ${ENABLE_CONTAINERS_ENV}=0 attaches nothing`, async () => {
		const { projectDir, ref } = await writeBuilder()
		process.env[ENABLE_CONTAINERS_ENV] = '0'

		const result = await resolveThroughDORef(projectDir, ref, 'attach')

		expect(result.workers[0]?.durableObjects).toEqual({ BUILDER: 'Builder' })
		expect(result.containerEngine).toBeUndefined()
	})

	test('refuse throws for the hosting worker', async () => {
		const { projectDir, ref } = await writeBuilder()

		await expect(resolveThroughDORef(projectDir, ref, 'refuse')).rejects.toThrow(
			/Referenced worker "container-builder" declares durable_object containers/
		)
	})
})

describe('referenced SQLite-backed Durable Objects', () => {
	const sqliteBuilder = [{ tag: 'v1', new_sqlite_classes: ['Builder'] }]

	test('a service-bound worker hosts its new_sqlite_classes class with useSQLite', async () => {
		const { projectDir, ref } = await writeBuilder(false, sqliteBuilder)

		const result = await resolveThroughServiceBinding(projectDir, ref, 'ignore')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: { className: 'Builder', useSQLite: true } })
	})

	test('a cross-worker Durable Object ref hosts its class with useSQLite', async () => {
		const { projectDir, ref } = await writeBuilder(false, sqliteBuilder)
		const config = {
			name: 'site',
			compatibilityDate: '2026-09-29',
			bindings: { durableObjects: { BUILDER: (ref as unknown as { BUILDER: unknown }).BUILDER } }
		} as unknown as DevflareConfig

		const result = await resolveDOBindings(config, projectDir)

		expect(result.workers[0]?.durableObjects).toEqual({
			BUILDER: { className: 'Builder', useSQLite: true }
		})
		// The referencing worker only points at the host; Miniflare reads the
		// storage backend from the worker that defines the namespace.
		expect(result.crossWorkerDOBindings).toEqual({
			BUILDER: { className: 'Builder', scriptName: 'container-builder' }
		})
	})

	test("the referenced worker's own migrations decide, so a new_classes class stays plain", async () => {
		const { projectDir, ref } = await writeBuilder(false, [{ tag: 'v1', new_classes: ['Builder'] }])

		const result = await resolveThroughServiceBinding(projectDir, ref, 'ignore')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: 'Builder' })
	})

	test('ignored containers leave a SQLite class with useSQLite and no container', async () => {
		const { projectDir, ref } = await writeBuilder(true, sqliteBuilder)

		const result = await resolveThroughServiceBinding(projectDir, ref, 'ignore')
		const host = result.workers.find(
			(worker) => worker.name === 'container-builder-durable-objects'
		)

		expect(host?.durableObjects).toEqual({ BUILDER: { className: 'Builder', useSQLite: true } })
	})
})
