import { describe, expect, test } from 'bun:test'
import * as miniflare from 'miniflare'
import type { DevflareConfig } from '../../../src/config'
import { buildInlineBridgeMfConfig } from '../../../src/test/simple-context-mfconfig'
import { applyMultiWorkerConfig } from '../../../src/test/simple-context-multi-worker'
import { toMiniflareOptions } from '../../../src/utils/miniflare-options'

/**
 * A main worker carrying per-worker settings the multi-worker rewrite must move:
 * compatibility flags, a queue producer and a Hyperdrive binding. The last two
 * were missing from the hand-kept list the rewrite used to copy from.
 */
const config = {
	name: 'primary-worker',
	compatibilityDate: '2026-04-26',
	compatibilityFlags: ['nodejs_compat'],
	bindings: {
		queues: { producers: { JOBS: 'jobs-queue' } },
		hyperdrive: {
			PG: { id: 'hyperdrive-id', localConnectionString: 'postgres://user:pass@localhost:5432/app' }
		}
	}
} satisfies DevflareConfig

/** One service-bound worker, which is what turns the test context multi-worker. */
const serviceBindingResolution = {
	workers: [
		{
			name: 'service-worker',
			modules: true,
			script: 'export default { fetch() { return new Response("svc") } }',
			compatibilityDate: '2026-04-26'
		}
	],
	primaryServiceBindings: { SERVICE: { name: 'service-worker' } }
} as unknown as Parameters<typeof applyMultiWorkerConfig>[2]

/** The single-worker baseline with the gateway script set, as createTestContext() has it by now. */
function buildMultiWorkerMfConfig() {
	const mfConfig = buildInlineBridgeMfConfig(config)
	mfConfig.script = 'export default { fetch() { return new Response("gateway") } }'
	// No test-context path sets a Miniflare-wide option today; one is added so the
	// rewrite is graded on keeping such options beside `workers`.
	mfConfig.host = '127.0.0.1'
	applyMultiWorkerConfig(mfConfig, config, serviceBindingResolution, null, miniflare)
	return mfConfig
}

describe('applyMultiWorkerConfig', () => {
	test('leaves only Miniflare-wide options at the top level and moves the rest onto the main worker', () => {
		const mfConfig = buildMultiWorkerMfConfig()

		expect(Object.keys(mfConfig).sort()).toEqual(['host', 'workers'])
		expect(mfConfig.workers[0].host).toBeUndefined()
		expect(mfConfig.workers[0]).toMatchObject({
			name: 'primary-worker',
			compatibilityDate: '2026-04-26',
			compatibilityFlags: ['nodejs_compat'],
			queueProducers: { JOBS: { queueName: 'jobs-queue' } },
			hyperdrives: { PG: 'postgres://user:pass@localhost:5432/app' },
			serviceBindings: { SERVICE: { name: 'service-worker' } }
		})
	})

	// Boots workerd: ~1.5s alone, and past bun's 5s default when sharing the box with other files.
	test('boots a main worker that holds its queue, Hyperdrive and service bindings', async () => {
		const options = await toMiniflareOptions(miniflare, { ...buildMultiWorkerMfConfig(), port: 0 })
		const runtime = new miniflare.Miniflare(options)
		try {
			const bindings = await runtime.getBindings('primary-worker')

			expect(Object.keys(bindings).sort()).toEqual(
				expect.arrayContaining(['JOBS', 'PG', 'SERVICE'])
			)
			expect(options.workers[0]?.config.compatibilityFlags).toEqual(['nodejs_compat'])
		} finally {
			await runtime.dispose()
		}
	}, 30_000)

	describe("a referenced worker's container engine", () => {
		// Not Miniflare's default socket, so a dropped option cannot pass by falling back to it.
		const referencedEngine = { localDocker: { socketPath: 'unix:///tmp/referenced-engine.sock' } }
		const ownEngine = { localDocker: { socketPath: 'unix:///tmp/own-engine.sock' } }

		/** The single-worker baseline, with this worker's own engine when given. */
		function baseline(engine?: typeof ownEngine) {
			const mfConfig = buildInlineBridgeMfConfig(config)
			mfConfig.script = 'export default {}'
			if (engine) mfConfig.containerEngine = engine
			return mfConfig
		}

		test('a service-bound worker carries its engine to the top level', () => {
			const mfConfig = baseline()
			applyMultiWorkerConfig(
				mfConfig,
				config,
				{ ...serviceBindingResolution, containerEngine: referencedEngine },
				null,
				miniflare
			)

			expect(mfConfig.containerEngine).toEqual(referencedEngine)
			expect(mfConfig.workers[0].containerEngine).toBeUndefined()
		})

		test('a cross-worker Durable Object host carries its engine to the top level', () => {
			const mfConfig = baseline()
			const doBindingResolution = {
				workers: [{ name: 'host-worker', modules: true, script: 'export default {}' }],
				crossWorkerDOBindings: { BUILDER: { className: 'Builder', scriptName: 'host-worker' } },
				containerEngine: referencedEngine
			} as unknown as Parameters<typeof applyMultiWorkerConfig>[3]
			applyMultiWorkerConfig(mfConfig, config, null, doBindingResolution, miniflare)

			expect(mfConfig.containerEngine).toEqual(referencedEngine)
		})

		test("this worker's own engine is kept over a referenced one", () => {
			const mfConfig = baseline(ownEngine)
			applyMultiWorkerConfig(
				mfConfig,
				config,
				{ ...serviceBindingResolution, containerEngine: referencedEngine },
				null,
				miniflare
			)

			expect(mfConfig.containerEngine).toEqual(ownEngine)
		})

		test('no engine is set when nothing prepared one', () => {
			const mfConfig = baseline()
			applyMultiWorkerConfig(mfConfig, config, serviceBindingResolution, null, miniflare)

			expect('containerEngine' in mfConfig).toBe(false)
		})
	})
})
