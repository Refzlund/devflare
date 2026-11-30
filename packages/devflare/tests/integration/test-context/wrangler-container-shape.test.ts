// =============================================================================
// Wrangler accepts what devflare compiles for a durable_object container, and
// maps it to the same Miniflare Durable Object options devflare's local runs use.
// =============================================================================
// → GOTCHA: this lives in a serial integration lane, not tests/unit, because
//   importing Wrangler loads Miniflare through CommonJS. In the unit lane's one
//   process that left other files' `await import('miniflare')` holding a
//   method-less instance on Linux CI (`runtime.dispose is not a function`).
//
// The oracle is the installed Wrangler itself: `unstable_readConfig` runs its
// config validation (which rejects any field the durable_object policy does not
// take), and `unstable_getMiniflareWorkerOptions` is how `wrangler dev` attaches
// the container. Asserting against a hand-written copy of either would only
// prove devflare agrees with this file.
// =============================================================================

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileConfig } from '../../../src/config/compiler'
import { brandAsLocalConfig } from '../../../src/config/resolve-phased'
import { configSchema, type DevflareConfig } from '../../../src/config/schema'
import {
	attachDurableObjectContainers,
	getDurableObjectBindingClassNames,
	planLocalDurableObjectContainers,
	toMiniflareContainerOption
} from '../../../src/test/durable-object-containers'

const projectDir = mkdtempSync(join(tmpdir(), 'devflare-wrangler-container-'))
afterAll(() => rmSync(projectDir, { recursive: true, force: true }))

mkdirSync(join(projectDir, 'container'), { recursive: true })
mkdirSync(join(projectDir, 'src'), { recursive: true })
writeFileSync(join(projectDir, 'container', 'Dockerfile'), 'FROM alpine:3.20\n')
writeFileSync(join(projectDir, 'src', 'index.ts'), 'export class Builder {}\nexport default {}\n')

/** Parse a devflare config the way loadConfig does, so defaults and unions apply. */
function parseConfig(input: Record<string, unknown>): DevflareConfig {
	return brandAsLocalConfig(configSchema.parse(input) as DevflareConfig)
}

/** Write a compiled Wrangler config and read it back through Wrangler's own validator. */
async function readThroughWrangler(config: DevflareConfig): Promise<{
	containers: unknown
	durableObjects: Record<string, unknown>
}> {
	const wranglerConfigPath = join(projectDir, 'wrangler.json')
	writeFileSync(
		wranglerConfigPath,
		JSON.stringify({ ...compileConfig(config), main: 'src/index.ts' }, null, 2)
	)
	const wrangler = await import('wrangler')
	const read = wrangler.unstable_readConfig({ config: wranglerConfigPath })
	const options = wrangler.unstable_getMiniflareWorkerOptions(wranglerConfigPath, undefined, {
		containerBuildId: 'parity'
	})
	return {
		containers: read.containers,
		durableObjects: options.workerOptions.durableObjects as Record<string, unknown>
	}
}

/** Importing Wrangler takes seconds; under a loaded unit lane the 5s default is too tight. */
const WRANGLER_TEST_TIMEOUT_MS = 30_000

const durableObjectPolicyConfig = {
	name: 'builder',
	compatibilityDate: '2026-09-29',
	bindings: { durableObjects: { BUILDER: 'Builder' } },
	containers: [
		{
			className: 'Builder',
			schedulingPolicy: 'durable_object',
			images: { base: { dockerfile: './container/Dockerfile' } }
		}
	],
	migrations: [{ tag: 'v1', new_sqlite_classes: ['Builder'] }]
}

describe('durable_object containers against the installed Wrangler', () => {
	test(
		'Wrangler validates the compiled entry',
		async () => {
			const { containers } = await readThroughWrangler(parseConfig(durableObjectPolicyConfig))

			expect(containers).toEqual([
				{
					class_name: 'Builder',
					scheduling_policy: 'durable_object',
					images: { base: { dockerfile: './container/Dockerfile' } },
					name: 'builder-builder'
				}
			])
		},
		WRANGLER_TEST_TIMEOUT_MS
	)

	test(
		"devflare attaches the same Durable Object container option as wrangler dev, up to each image's local tag",
		async () => {
			const config = parseConfig(durableObjectPolicyConfig)
			const { durableObjects } = await readThroughWrangler(config)

			const [planned] = planLocalDurableObjectContainers(config, projectDir)
			const devflareEntry = attachDurableObjectContainers(
				{ BUILDER: 'Builder' },
				getDurableObjectBindingClassNames(config),
				new Map([[planned.className, toMiniflareContainerOption(planned)]])
			)

			const withoutTags = (entry: unknown) =>
				JSON.parse(JSON.stringify(entry).replace(/"image":"[^"]+"/g, '"image":"<tag>"'))
			expect(withoutTags(devflareEntry)).toEqual(withoutTags(durableObjects))
			expect(durableObjects.BUILDER).toMatchObject({ useSQLite: true })
		},
		WRANGLER_TEST_TIMEOUT_MS
	)

	test(
		'Wrangler rejects an application-wide field on the durable_object policy, which the schema refuses first',
		async () => {
			const input = {
				...durableObjectPolicyConfig,
				containers: [{ ...durableObjectPolicyConfig.containers[0], maxInstances: 2 }]
			}
			expect(configSchema.safeParse(input).success).toBe(false)

			const forced = parseConfig(durableObjectPolicyConfig)
			const compiled = compileConfig(forced)
			const wranglerConfigPath = join(projectDir, 'wrangler.json')
			writeFileSync(
				wranglerConfigPath,
				JSON.stringify({
					...compiled,
					main: 'src/index.ts',
					containers: [{ ...compiled.containers?.[0], max_instances: 2 }]
				})
			)
			const wrangler = await import('wrangler')
			expect(() => wrangler.unstable_readConfig({ config: wranglerConfigPath })).toThrow(
				'Unsupported fields for Durable Object-managed Containers'
			)
		},
		WRANGLER_TEST_TIMEOUT_MS
	)
})
