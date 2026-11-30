// =============================================================================
// A durable_object scheduling-policy container under `devflare dev`
// =============================================================================
// The dev server hosts each Durable Object in a worker of its own
// (`do-<binding>`), bundles its module with the dev Durable Object transform,
// and reaches it from the gateway through `scriptName`. That is a different
// shape from createTestContext(), so it is graded on its own: the same
// container, started from the same Durable Object, must see its intercepts
// reach the `WorkerEntrypoint` its module exports, and nothing else leave.
//
// → Needs DEVFLARE_CONTAINER_TESTS=1, a reachable engine, and Linux or macOS;
//   see the fixture's resolveContainerTestSkipReason().
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'pathe'
import { createDevServer, type DevServer } from '../../../src/dev-server'
import { localContainerImageTag } from '../../../src/test/durable-object-containers'
import { cleanupTempDirs, getAvailablePort } from '../helpers/built-devflare.helpers'
import {
	builderContainerConfig,
	CONTAINER_TEST_TIMEOUT_MS,
	durableObjectModuleSource,
	NETWORK_REFUSAL,
	type ProbeResult,
	resolveContainerTestSkipReason,
	writeContainerImage
} from '../helpers/durable-object-container.fixture'
import { createProject } from './worker-only-multi-surface.helpers'

const skipReason = await resolveContainerTestSkipReason()
const tempDirs: string[] = []

/**
 * The Durable Object's fetch entry: `/images` answers `ctx.container.images`,
 * and `/probe?mode=…&url=…` runs one probe.
 */
const builderFetchSource = String.raw`
	async fetch({ request }) {
		const url = new URL(request.url)
		if (url.pathname === '/images') return Response.json(this.images())
		return Response.json(await this.probe(url.searchParams.get('mode'), url.searchParams.getAll('url')))
	}
`

describe.skipIf(skipReason !== null)('durable_object container under devflare dev', () => {
	let projectDir = ''
	let devServer: DevServer | null = null
	let workerUrl = ''

	beforeAll(async () => {
		if (skipReason !== null) return
		const port = await getAvailablePort()
		workerUrl = `http://127.0.0.1:${port}`
		projectDir = await createProject(tempDirs, {
			prefix: 'devflare-do-container-dev-',
			config: `export default ${JSON.stringify(
				{
					name: 'durable-object-container-dev',
					compatibilityDate: '2026-09-29',
					files: { fetch: 'src/fetch.ts', durableObjects: 'src/do/*.ts' },
					bindings: { durableObjects: { BUILDER: 'Builder' } },
					...builderContainerConfig
				},
				null,
				'\t'
			)}`,
			files: {
				'src/fetch.ts': String.raw`
export async function fetch({ request, env }) {
	const url = new URL(request.url)
	const name = url.searchParams.get('mode') ?? 'images'
	return env.BUILDER.get(env.BUILDER.idFromName(name)).fetch(request)
}
`.trim(),
				'src/do/builder.ts': durableObjectModuleSource(builderFetchSource)
			}
		})
		await writeContainerImage(projectDir)

		devServer = createDevServer({
			cwd: projectDir,
			miniflarePort: port,
			enableVite: false,
			persist: false
		})
		await devServer.start()
	}, CONTAINER_TEST_TIMEOUT_MS)

	afterAll(async () => {
		if (devServer) await devServer.stop()
		await cleanupTempDirs(tempDirs)
	}, CONTAINER_TEST_TIMEOUT_MS)

	/** Run one probe through the dev server's gateway. */
	async function probe(mode: string, urls: string[]): Promise<ProbeResult[]> {
		const query = new URLSearchParams({ mode })
		for (const url of urls) query.append('url', url)
		const response = await fetch(`${workerUrl}/probe?${query}`)
		expect(response.status).toBe(200)
		return (await response.json()) as ProbeResult[]
	}

	test('ctx.container.images names the image the dev server built', async () => {
		const response = await fetch(`${workerUrl}/images`)

		expect(await response.json()).toEqual({
			base: localContainerImageTag(projectDir, 'Builder', 'base')
		})
	})

	test(
		'intercepts reach the module WorkerEntrypoint; enableInternet: false blocks the rest',
		async () => {
			const results = await probe('named', [
				'http://named.devflare.test/a',
				'https://secure.devflare.test/b',
				'http://example.com/'
			])

			console.log('[durable_object container, dev] named:', JSON.stringify(results))
			expect(results[0]).toMatchObject({
				ok: true,
				body: 'intercepted GET http://named.devflare.test/a'
			})
			expect(results[1]).toMatchObject({
				ok: true,
				body: 'intercepted GET https://secure.devflare.test/b'
			})
			expect(results[2].ok).toBe(false)
			expect(results[2].error).toMatch(NETWORK_REFUSAL)
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'the catch-all intercepts reach the module WorkerEntrypoint',
		async () => {
			const results = await probe('catch-all', [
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
