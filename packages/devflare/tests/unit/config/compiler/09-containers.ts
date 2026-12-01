// =============================================================================
// Config Compiler Tests — Transforms DevflareConfig to wrangler.jsonc
// =============================================================================

import { describe, expect, test } from 'bun:test'

import { preview } from '../../../../src/config'

import {
	compileBuildConfig,
	compileConfig,
	compileDOWorkerConfig,
	rebaseWranglerConfigPaths
} from '../../../../src/config/compiler'

import { brandAsLocalConfig } from '../../../../src/config/resolve-phased'

import type { DevflareConfig } from '../../../../src/config/schema'

const baseConfig = brandAsLocalConfig({
	name: 'my-worker',
	compatibilityDate: '2025-01-07',
	compatibilityFlags: []
} satisfies DevflareConfig)

describe('compileConfig', () => {
	describe('containers', () => {
		test('compiles native Containers config to Wrangler containers', () => {
			const result = compileConfig({
				...baseConfig,
				containers: [
					{
						className: 'MyContainer',
						image: './Dockerfile',
						maxInstances: 2,
						instanceType: 'basic',
						name: 'api-container',
						imageBuildContext: './container',
						imageVars: {
							NODE_VERSION: '22'
						},
						rolloutActiveGracePeriod: 30,
						rolloutStepPercentage: [10, 50, 100]
					}
				]
			})

			expect(result.containers).toEqual([
				{
					class_name: 'MyContainer',
					image: './Dockerfile',
					max_instances: 2,
					instance_type: 'basic',
					name: 'api-container',
					image_build_context: './container',
					image_vars: {
						NODE_VERSION: '22'
					},
					rollout_active_grace_period: 30,
					rollout_step_percentage: [10, 50, 100]
				}
			])
		})

		test('compiles a durable_object container to the fields Wrangler accepts for that policy', () => {
			const result = compileConfig({
				...baseConfig,
				containers: [
					{
						className: 'Builder',
						schedulingPolicy: 'durable_object',
						name: 'builder',
						images: {
							base: {
								dockerfile: './container/Dockerfile',
								buildContext: './container',
								buildVars: { BUN_VERSION: '1.4.2' }
							},
							plain: { dockerfile: './plain/Dockerfile' },
							pinned: { image: 'registry.cloudflare.com/acct/builder@sha256:abc' }
						}
					}
				]
			})

			expect(result.containers).toEqual([
				{
					class_name: 'Builder',
					scheduling_policy: 'durable_object',
					name: 'builder',
					images: {
						base: {
							dockerfile: './container/Dockerfile',
							build_context: './container',
							build_vars: { BUN_VERSION: '1.4.2' }
						},
						plain: { dockerfile: './plain/Dockerfile' },
						pinned: { image: 'registry.cloudflare.com/acct/builder@sha256:abc' }
					}
				}
			])
		})

		test('compiles a durable_object container with no images to class and policy alone', () => {
			const result = compileConfig({
				...baseConfig,
				containers: [{ className: 'Sandbox', schedulingPolicy: 'durable_object' }]
			})

			expect(result.containers).toEqual([
				{ class_name: 'Sandbox', scheduling_policy: 'durable_object' }
			])
		})

		test('writes scheduling_policy for a default container only when the config spells it', () => {
			const result = compileConfig({
				...baseConfig,
				containers: [
					{ className: 'Explicit', schedulingPolicy: 'default', image: './Dockerfile' },
					{ className: 'Implicit', image: './Dockerfile' }
				]
			})

			expect(result.containers).toEqual([
				{ class_name: 'Explicit', scheduling_policy: 'default', image: './Dockerfile' },
				{ class_name: 'Implicit', image: './Dockerfile' }
			])
		})
	})
})
