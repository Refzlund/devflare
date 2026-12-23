// =============================================================================
// bootTestRuntime — initialization-order coverage (F49)
// =============================================================================
// Pin the contract that `bootTestRuntime` only ever takes one of two paths
// based on the `usesMultiWorker` flag, and that the bridge-backed path's
// `client` is preserved while the multi-worker path leaves it null.
// =============================================================================

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'

// → GOTCHA: Bun's `mock.module()` is process-global and outlives this file. The
//   unit lane runs every file in ONE process, in directory order, so a mock
//   that only fakes would reach every file that runs after this one. That
//   order is the filesystem's: adding unrelated test files on Linux put this
//   file before simple-context-multi-worker and local-secrets, whose
//   `new Miniflare()` then built the fake (`runtime.dispose is not a
//   function`). So each mock below forwards to the real module unless this
//   file's own tests are running.
let faking = false

beforeAll(() => {
	faking = true
})

afterAll(() => {
	faking = false
})

// We mock the two collaborators via module patching at import time.
const startBridgeBackedTestContextMock = mock(async (_mfConfig: any) => ({
	port: 4321,
	client: { __isBridge: true } as any,
	miniflare: { __label: 'bridge-mf' },
	miniflareBindings: { B: 1 }
}))

const getAvailablePortMock = mock(async () => 5678)

// Loaded before the mocks are installed, so a forwarded call reaches the real
// export and the real v4→v5 option conversion (toMiniflareOptions) still runs
// on the boot path.
const realStartup = await import('../../../src/test/simple-context-startup')
const realPaths = await import('../../../src/test/simple-context-paths')
const realMiniflare = await import('miniflare')
// Held as values now: if Bun patches a module namespace in place, reading them
// through the namespace later would return the mocks and recurse.
const RealMiniflare = realMiniflare.Miniflare
const realStartBridgeBackedTestContext = realStartup.startBridgeBackedTestContext
const realGetAvailablePort = realPaths.getAvailablePort
const realResolveTransportFile = realPaths.resolveTransportFile

const miniflareCtorCalls: any[] = []
class FakeMiniflare {
	ready = Promise.resolve()
	private _port: number
	constructor(opts: any) {
		if (!faking) {
			// Outside this file's tests, construct the real thing; a constructor
			// may return a different object.
			// biome-ignore lint/correctness/noConstructorReturn: forwarding outside this file's tests
			return new RealMiniflare(opts) as unknown as FakeMiniflare
		}
		miniflareCtorCalls.push(opts)
		this._port = opts.port
	}
	async getBindings() {
		return { MW: this._port }
	}
}

mock.module('../../../src/test/simple-context-startup', () => ({
	...realStartup,
	startBridgeBackedTestContext: (mfConfig: any) =>
		faking ? startBridgeBackedTestContextMock(mfConfig) : realStartBridgeBackedTestContext(mfConfig)
}))

mock.module('../../../src/test/simple-context-paths', () => ({
	...realPaths,
	getAvailablePort: () => (faking ? getAvailablePortMock() : realGetAvailablePort()),
	resolveTransportFile: (...args: Parameters<typeof realPaths.resolveTransportFile>) =>
		faking ? null : realResolveTransportFile(...args)
}))

// Only the Miniflare class is faked, and only while this file's tests run.
mock.module('miniflare', () => ({
	...realMiniflare,
	Miniflare: FakeMiniflare
}))

// Note: we deliberately do NOT mock '../../../src/utils/send-email' here.
// Bun's `mock.module()` is process-global and leaks the patched module into
// every other test file that runs in the same process — patching it here
// would silently corrupt e.g. tests/unit/runtime/context.test.ts which
// observes `runWithContext`'s env identity. The real `wrapEnvSendEmailBindings`
// is a no-op for envs without SendEmail bindings, which is what the fixtures
// below provide, so the bridge / multi-worker assertions below are unaffected.

import { bootTestRuntime } from '../../../src/test/simple-context-runtime'

describe('bootTestRuntime', () => {
	test('bridge-backed path returns the bridge client and skips Miniflare boot', async () => {
		startBridgeBackedTestContextMock.mockClear()
		miniflareCtorCalls.length = 0

		const result = await bootTestRuntime({ workers: [{ name: 'main' }] }, false)

		expect(startBridgeBackedTestContextMock).toHaveBeenCalledTimes(1)
		expect(miniflareCtorCalls.length).toBe(0)
		expect(result.activePort).toBe(4321)
		expect(result.client).not.toBeNull()
		expect(result.miniflare).toEqual({ __label: 'bridge-mf' })
		expect(result.miniflareBindings).toEqual({ B: 1 })
	})

	test('multi-worker path boots Miniflare on a fresh port and returns no client', async () => {
		startBridgeBackedTestContextMock.mockClear()
		miniflareCtorCalls.length = 0

		const worker = (name: string) => ({ name, modules: true, script: 'export default {}' })
		const result = await bootTestRuntime({ workers: [worker('main'), worker('svc')] }, true)

		expect(startBridgeBackedTestContextMock).not.toHaveBeenCalled()
		expect(miniflareCtorCalls.length).toBe(1)
		expect(miniflareCtorCalls[0].port).toBe(5678)
		// Miniflare 5's shape: the converter moved each worker under `config`.
		expect(
			miniflareCtorCalls[0].workers.map(
				(worker: { config: { name: string } }) => worker.config.name
			)
		).toEqual(['main', 'svc'])
		expect(result.activePort).toBe(5678)
		expect(result.client).toBeNull()
		expect(result.miniflareBindings).toEqual({ MW: 5678 })
	})
})
