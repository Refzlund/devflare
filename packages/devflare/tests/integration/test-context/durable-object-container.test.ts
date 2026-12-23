// =============================================================================
// A durable_object scheduling-policy container, end to end on a real engine
// =============================================================================
// One project defines a container with `schedulingPolicy: 'durable_object'`.
// The test compiles it to Wrangler's shape, then starts it through
// `createTestContext()`: devflare builds the named image with Docker or Podman
// and attaches it to the Durable Object in Miniflare, and the object drives the
// container through `ctx.container` — `images`, `start({ enableInternet: false })`,
// and the outbound intercepts, which must reach the Worker's `WorkerEntrypoint`.
// The `devflare dev` path is graded by dev-server/durable-object-container-dev.test.ts.
//
// → Needs DEVFLARE_CONTAINER_TESTS=1, a reachable engine, Linux or macOS (workerd
//   cannot reach a Windows named pipe), and network access to build the image
//   and pull Miniflare's egress interceptor. Without them it is reported as a
//   skip, never as a pass.
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { env } from '../../../src'
import { compileConfig } from '../../../src/config/compiler'
import { brandAsLocalConfig } from '../../../src/config/resolve-phased'
import { configSchema, type DevflareConfig } from '../../../src/config/schema'
import { createTestContext } from '../../../src/test'
import { localContainerImageTag } from '../../../src/test/durable-object-containers'
import {
	builderContainerConfig,
	CONTAINER_TEST_TIMEOUT_MS,
	durableObjectModuleSource,
	NETWORK_REFUSAL,
	type ProbeResult,
	resolveContainerTestSkipReason,
	writeContainerImage
} from '../helpers/durable-object-container.fixture'

const skipReason = await resolveContainerTestSkipReason()

/** The devflare config the fixture project carries, as a plain object. */
const projectConfig = {
	name: 'durable-object-container-fixture',
	compatibilityDate: '2026-09-29',
	files: { durableObjects: 'src/do.*.ts' },
	bindings: { durableObjects: { BUILDER: 'Builder' } },
	...builderContainerConfig
}

/** The Durable Object stub the test drives. */
interface BuilderStub {
	images(): Promise<Record<string, string>>
	probe(mode: 'open' | 'none' | 'named' | 'catch-all', urls: string[]): Promise<ProbeResult[]>
}

let projectDir = ''

/** Write the fixture project, Dockerfile included, into a fresh temp directory. */
async function writeProject(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'devflare-do-container-'))
	await mkdir(join(dir, 'src'), { recursive: true })
	await writeFile(
		join(dir, 'devflare.config.ts'),
		`export default ${JSON.stringify(projectConfig, null, '	')}
`
	)
	await writeFile(join(dir, 'src', 'do.builder.ts'), durableObjectModuleSource())
	await writeContainerImage(dir)
	return dir
}

/** The Durable Object behind `env.BUILDER`, by name. */
function builder(name: string): BuilderStub {
	const namespace = (env as unknown as Record<string, { getByName(name: string): BuilderStub }>)
		.BUILDER
	return namespace.getByName(name)
}

describe.skipIf(skipReason !== null)('durable_object container through createTestContext', () => {
	beforeAll(async () => {
		if (skipReason !== null) return
		projectDir = await writeProject()
		await createTestContext(join(projectDir, 'devflare.config.ts'))
	}, CONTAINER_TEST_TIMEOUT_MS)

	afterAll(async () => {
		if (skipReason !== null) return
		await env.dispose()
		if (projectDir) await rm(projectDir, { recursive: true, force: true })
	})

	test('compiles to Wrangler durable_object shape', () => {
		const config = brandAsLocalConfig(configSchema.parse(projectConfig) as DevflareConfig)
		expect(compileConfig(config).containers).toEqual([
			{
				class_name: 'Builder',
				scheduling_policy: 'durable_object',
				images: { base: { dockerfile: './container/Dockerfile' } }
			}
		])
	})

	test('ctx.container.images names the image devflare built', async () => {
		expect(await builder('images').images()).toEqual({
			base: localContainerImageTag(projectDir, 'Builder', 'base')
		})
	})

	test(
		'control: with enableInternet: true the same container reaches the Internet',
		async () => {
			const results = await builder('open').probe('open', ['http://example.com/'])

			console.log('[durable_object container] open:', JSON.stringify(results))
			expect(results[0]).toMatchObject({ ok: true, status: 200 })
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'enableInternet: false holds: with no intercept, no request leaves the container',
		async () => {
			const results = await builder('none').probe('none', [
				'http://example.com/',
				'https://example.com/'
			])

			console.log('[durable_object container] blocked:', JSON.stringify(results))
			for (const result of results) {
				expect(result.ok).toBe(false)
				expect(result.error).toMatch(NETWORK_REFUSAL)
			}
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'interceptOutboundHttp and interceptOutboundHttps reach the Worker; other hosts stay blocked',
		async () => {
			const results = await builder('named').probe('named', [
				'http://named.devflare.test/a',
				'https://secure.devflare.test/b',
				'http://example.com/'
			])

			expect(results[0]).toMatchObject({
				ok: true,
				status: 200,
				body: 'intercepted GET http://named.devflare.test/a'
			})
			expect(results[1]).toMatchObject({
				ok: true,
				status: 200,
				body: 'intercepted GET https://secure.devflare.test/b'
			})
			console.log('[durable_object container] named:', JSON.stringify(results))
			expect(results[2]).toMatchObject({ ok: false })
			expect(results[2].error).toMatch(NETWORK_REFUSAL)
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'interceptAllOutboundHttp and interceptOutboundHttps("*") catch every host',
		async () => {
			const results = await builder('catch-all').probe('catch-all', [
				'http://anything.example/c',
				'https://anything.example/d'
			])

			expect(results.map((result) => result.body)).toEqual([
				'intercepted GET http://anything.example/c',
				'intercepted GET https://anything.example/d'
			])
		},
		CONTAINER_TEST_TIMEOUT_MS
	)
})
