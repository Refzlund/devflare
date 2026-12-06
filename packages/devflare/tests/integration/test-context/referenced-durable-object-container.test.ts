// =============================================================================
// A referenced worker's durable_object container, through createTestContext()
// =============================================================================
// The test's own config has no container. It reaches one through a service
// binding to a builder worker it only references with `ref()`, and the builder
// forwards to its own container-backed Durable Object, as the server builder
// in the lean-renders plan does. devflare hosts that Durable Object in the
// referenced worker's `<name>-durable-objects` worker, so the container has to
// be attached there, with the Durable Object module's `WorkerEntrypoint`
// exported beside it for `ctx.exports`.
// A cross-worker Durable Object ref is the other way to reach a referenced
// worker's class; referenced-durable-object-container-do-ref.test.ts grades it.
//
// → Needs DEVFLARE_CONTAINER_TESTS=1, a reachable engine and Linux or macOS;
//   see the fixture's resolveContainerTestSkipReason().
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { env } from '../../../src'
import { createTestContext } from '../../../src/test'
import { localContainerImageTag } from '../../../src/test/durable-object-containers'
import {
	CONTAINER_TEST_TIMEOUT_MS,
	NETWORK_REFUSAL,
	type ProbeResult,
	REFERENCED_BUILDER_ENTRYPOINT,
	referencedBuilderPrelude,
	resolveContainerTestSkipReason,
	writeReferencedBuilder
} from '../helpers/durable-object-container.fixture'

const skipReason = await resolveContainerTestSkipReason()

/** The referenced builder's entrypoint, as the service binding exposes it. */
interface BuilderService {
	images(): Promise<Record<string, string>>
	probe(mode: 'open' | 'none' | 'named' | 'catch-all', urls: string[]): Promise<ProbeResult[]>
}

let projectDir = ''
let builderDir = ''

/** The service binding to the referenced builder. */
function builderService(): BuilderService {
	return (env as unknown as { BUILDER_SERVICE: BuilderService }).BUILDER_SERVICE
}

describe.skipIf(skipReason !== null)(
	"a referenced worker's durable_object container through createTestContext",
	() => {
		beforeAll(async () => {
			if (skipReason !== null) return
			projectDir = await mkdtemp(join(tmpdir(), 'devflare-ref-do-container-'))
			builderDir = await writeReferencedBuilder(projectDir)
			await mkdir(join(projectDir, 'src'), { recursive: true })
			await writeFile(
				join(projectDir, 'src', 'fetch.ts'),
				"export default async function fetch() { return new Response('gateway') }\n"
			)
			await writeFile(
				join(projectDir, 'devflare.config.ts'),
				[
					referencedBuilderPrelude(),
					'export default {',
					"\tname: 'referenced-container-gateway',",
					"\tcompatibilityDate: '2026-09-29',",
					`\tbindings: { services: { BUILDER_SERVICE: builder.worker('${REFERENCED_BUILDER_ENTRYPOINT}') } }`,
					'}',
					''
				].join('\n')
			)
			await createTestContext(join(projectDir, 'devflare.config.ts'))
		}, CONTAINER_TEST_TIMEOUT_MS)

		afterAll(async () => {
			if (skipReason !== null) return
			await env.dispose()
			if (projectDir) await rm(projectDir, { recursive: true, force: true })
		})

		test('ctx.container.images names the image built from the referenced config', async () => {
			expect(await builderService().images()).toEqual({
				base: localContainerImageTag(builderDir, 'Builder', 'base')
			})
		})

		test(
			'intercepts reach the referenced module WorkerEntrypoint; enableInternet: false blocks the rest',
			async () => {
				const results = await builderService().probe('named', [
					'http://named.devflare.test/a',
					'https://secure.devflare.test/b',
					'http://example.com/'
				])

				console.log('[referenced durable_object container] named:', JSON.stringify(results))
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
				expect(results[2]).toMatchObject({ ok: false })
				expect(results[2].error).toMatch(NETWORK_REFUSAL)
			},
			CONTAINER_TEST_TIMEOUT_MS
		)

		test(
			'control: with enableInternet: true the same container reaches the Internet',
			async () => {
				const results = await builderService().probe('open', ['http://example.com/'])

				console.log('[referenced durable_object container] open:', JSON.stringify(results))
				expect(results[0]).toMatchObject({ ok: true, status: 200 })
			},
			CONTAINER_TEST_TIMEOUT_MS
		)
	}
)
