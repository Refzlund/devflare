// =============================================================================
// A referenced worker's durable_object container under `devflare dev`
// =============================================================================
// The dev server's own worker has no container: its fetch handler calls a
// builder worker it only references, through a service binding, and the
// builder forwards to its container-backed Durable Object. The dev server
// resolves referenced workers the way createTestContext() does, so the same
// attachment must hold here, under the dev server's own Miniflare options.
//
// → Needs DEVFLARE_CONTAINER_TESTS=1, a reachable engine and Linux or macOS;
//   see the fixture's resolveContainerTestSkipReason().
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createDevServer, type DevServer } from '../../../src/dev-server'
import { localContainerImageTag } from '../../../src/test/durable-object-containers'
import { cleanupTempDirs, getAvailablePort } from '../helpers/built-devflare.helpers'
import {
	CONTAINER_TEST_TIMEOUT_MS,
	NETWORK_REFUSAL,
	type ProbeResult,
	REFERENCED_BUILDER_ENTRYPOINT,
	referencedBuilderPrelude,
	resolveContainerTestSkipReason,
	writeReferencedBuilder
} from '../helpers/durable-object-container.fixture'
import { createProject } from './worker-only-multi-surface.helpers'

const skipReason = await resolveContainerTestSkipReason()
const tempDirs: string[] = []

describe.skipIf(skipReason !== null)(
	"a referenced worker's durable_object container under devflare dev",
	() => {
		let builderDir = ''
		let devServer: DevServer | null = null
		let workerUrl = ''

		beforeAll(async () => {
			if (skipReason !== null) return
			const port = await getAvailablePort()
			workerUrl = `http://127.0.0.1:${port}`
			const projectDir = await createProject(tempDirs, {
				prefix: 'devflare-ref-do-container-dev-',
				config: [
					referencedBuilderPrelude(),
					'export default {',
					"\tname: 'referenced-container-dev',",
					"\tcompatibilityDate: '2026-09-29',",
					"\tfiles: { fetch: 'src/fetch.ts' },",
					`\tbindings: { services: { BUILDER_SERVICE: builder.worker('${REFERENCED_BUILDER_ENTRYPOINT}') } }`,
					'}'
				].join('\n'),
				files: {
					'src/fetch.ts': String.raw`
export async function fetch({ request, env }) {
	const url = new URL(request.url)
	if (url.pathname === '/images') return Response.json(await env.BUILDER_SERVICE.images())
	return Response.json(
		await env.BUILDER_SERVICE.probe(url.searchParams.get('mode'), url.searchParams.getAll('url'))
	)
}
`.trim()
				}
			})
			builderDir = await writeReferencedBuilder(projectDir)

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

		test('ctx.container.images names the image built from the referenced config', async () => {
			const response = await fetch(`${workerUrl}/images`)

			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({
				base: localContainerImageTag(builderDir, 'Builder', 'base')
			})
		})

		test(
			'intercepts reach the referenced module WorkerEntrypoint; enableInternet: false blocks the rest',
			async () => {
				const query = new URLSearchParams({ mode: 'named' })
				for (const url of [
					'http://named.devflare.test/a',
					'https://secure.devflare.test/b',
					'http://example.com/'
				]) {
					query.append('url', url)
				}
				const response = await fetch(`${workerUrl}/probe?${query}`)
				expect(response.status).toBe(200)
				const results = (await response.json()) as ProbeResult[]

				console.log('[referenced durable_object container, dev] named:', JSON.stringify(results))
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
	}
)
