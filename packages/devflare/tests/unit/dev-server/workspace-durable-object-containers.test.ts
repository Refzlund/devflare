import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DevflareConfig } from '../../../src/config'
import {
	assertNoLocalDurableObjectContainers,
	prepareWorkspaceApp
} from '../../../src/dev-server/workspace/prepare-app'

const tempDirs: string[] = []

afterAll(async () => {
	for (const dir of tempDirs) await rm(dir, { recursive: true, force: true })
})

const originalFlag = process.env.DEVFLARE_ENABLE_CONTAINERS

afterEach(() => {
	if (originalFlag === undefined) delete process.env.DEVFLARE_ENABLE_CONTAINERS
	else process.env.DEVFLARE_ENABLE_CONTAINERS = originalFlag
})

/** An app config with one container under the given scheduling policy. */
function appConfig(schedulingPolicy: 'durable_object' | 'default'): DevflareConfig {
	return {
		name: 'builder',
		compatibilityDate: '2026-09-29',
		containers: [
			schedulingPolicy === 'durable_object'
				? { className: 'Builder', schedulingPolicy }
				: { className: 'Builder', image: './Dockerfile' }
		]
	} as DevflareConfig
}

describe('workspace dev and durable_object containers', () => {
	test('refuses an app with a durable_object container, naming the class and the opt-out', () => {
		delete process.env.DEVFLARE_ENABLE_CONTAINERS
		expect(() =>
			assertNoLocalDurableObjectContainers('render', appConfig('durable_object'), '/apps/render')
		).toThrow(
			/"render" declares durable_object containers \(Builder\).*DEVFLARE_ENABLE_CONTAINERS=0/
		)
	})

	test('admits it with DEVFLARE_ENABLE_CONTAINERS=0, and admits a default-policy container', () => {
		process.env.DEVFLARE_ENABLE_CONTAINERS = '0'
		expect(() =>
			assertNoLocalDurableObjectContainers('render', appConfig('durable_object'), '/apps/render')
		).not.toThrow()

		delete process.env.DEVFLARE_ENABLE_CONTAINERS
		expect(() =>
			assertNoLocalDurableObjectContainers('render', appConfig('default'), '/apps/render')
		).not.toThrow()
	})
})

/**
 * Write an app whose only service binding is a `ref()` to a builder worker
 * whose Durable Object carries a durable_object container.
 *
 * @returns The app's config path.
 */
async function writeAppReferencingABuilder(): Promise<string> {
	const appDir = await mkdtemp(join(tmpdir(), 'devflare-ws-ref-container-'))
	tempDirs.push(appDir)
	const builderDir = join(appDir, 'builder')
	await mkdir(join(builderDir, 'src'), { recursive: true })
	await writeFile(
		join(builderDir, 'src', 'ep.builder.ts'),
		"import { WorkerEntrypoint } from 'cloudflare:workers'\nexport class BuilderEntrypoint extends WorkerEntrypoint {}\n"
	)
	await writeFile(
		join(builderDir, 'src', 'do.builder.ts'),
		"import { DurableObject } from 'cloudflare:workers'\nexport class Builder extends DurableObject {}\n"
	)
	await writeFile(
		join(builderDir, 'devflare.config.ts'),
		`export default ${JSON.stringify({
			name: 'container-builder',
			compatibilityDate: '2026-09-29',
			files: { fetch: false, entrypoints: 'src/ep.*.ts', durableObjects: 'src/do.*.ts' },
			bindings: { durableObjects: { BUILDER: 'Builder' } },
			containers: [
				{
					className: 'Builder',
					schedulingPolicy: 'durable_object',
					images: { base: { dockerfile: './container/Dockerfile' } }
				}
			]
		})}\n`
	)
	const refModule = pathToFileURL(join(import.meta.dir, '../../../src/config/ref.ts')).href
	const configPath = join(appDir, 'devflare.config.ts')
	await writeFile(
		configPath,
		[
			`import { ref } from '${refModule}'`,
			"const builder = ref(() => import('./builder/devflare.config.ts'))",
			'export default {',
			"\tname: 'render',",
			"\tcompatibilityDate: '2026-09-29',",
			"\tbindings: { services: { BUILDER_SERVICE: builder.worker('BuilderEntrypoint') } }",
			'}',
			''
		].join('\n')
	)
	return configPath
}

describe("workspace dev and a referenced worker's durable_object containers", () => {
	test('prepareWorkspaceApp refuses an app that reaches one through a service binding', async () => {
		delete process.env.DEVFLARE_ENABLE_CONTAINERS
		const configPath = await writeAppReferencingABuilder()

		await expect(
			prepareWorkspaceApp({
				configPath,
				appCwd: join(configPath, '..'),
				directSocketPort: 0,
				vite: false,
				vitePort: 0,
				persist: false,
				debug: false,
				verbose: false,
				browserShimPort: 0,
				r2PresignSecret: 'test-secret',
				host: '127.0.0.1'
			})
		).rejects.toThrow(
			/Referenced worker "container-builder" declares durable_object containers \(Builder\)/
		)
	}, 30_000)
})
