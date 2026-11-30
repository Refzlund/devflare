import { afterEach, describe, expect, test } from 'bun:test'
import type { DevflareConfig } from '../../../src/config'
import { assertNoLocalDurableObjectContainers } from '../../../src/dev-server/workspace/prepare-app'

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
