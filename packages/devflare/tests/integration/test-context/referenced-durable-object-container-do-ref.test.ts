// =============================================================================
// A cross-worker Durable Object ref to a container-backed class
// =============================================================================
// The test's config binds `BUILDER` to the referenced builder's `Builder`
// class (`builder.BUILDER`), so devflare hosts the class in a worker named
// after the builder and the test drives the Durable Object directly. The
// container must be attached in that hosting worker, and its intercept target
// exported from it. The service-binding route is graded by
// referenced-durable-object-container.test.ts.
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
	referencedBuilderPrelude,
	resolveContainerTestSkipReason,
	writeReferencedBuilder
} from '../helpers/durable-object-container.fixture'

const skipReason = await resolveContainerTestSkipReason()

/** The Durable Object stub the test drives. */
interface BuilderStub {
	images(): Promise<Record<string, string>>
	probe(mode: 'open' | 'none' | 'named' | 'catch-all', urls: string[]): Promise<ProbeResult[]>
}

let projectDir = ''
let builderDir = ''

/** The referenced Durable Object behind `env.BUILDER`, by name. */
function builder(name: string): BuilderStub {
	const namespace = (env as unknown as Record<string, { getByName(name: string): BuilderStub }>)
		.BUILDER
	return namespace.getByName(name)
}

describe.skipIf(skipReason !== null)(
	'a cross-worker Durable Object ref to a durable_object container',
	() => {
		beforeAll(async () => {
			if (skipReason !== null) return
			projectDir = await mkdtemp(join(tmpdir(), 'devflare-ref-do-container-doref-'))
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
					"\tname: 'referenced-container-do-ref',",
					"\tcompatibilityDate: '2026-09-29',",
					'\tbindings: { durableObjects: { BUILDER: builder.BUILDER } }',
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
			expect(await builder('images').images()).toEqual({
				base: localContainerImageTag(builderDir, 'Builder', 'base')
			})
		})

		test(
			'the catch-all intercepts reach the hosting worker WorkerEntrypoint',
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

		test(
			'enableInternet: false holds: with no intercept, no request leaves the container',
			async () => {
				const results = await builder('none').probe('none', ['http://example.com/'])

				expect(results[0].ok).toBe(false)
				expect(results[0].error).toMatch(NETWORK_REFUSAL)
			},
			CONTAINER_TEST_TIMEOUT_MS
		)
	}
)
