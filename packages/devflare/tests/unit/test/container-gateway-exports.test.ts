import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DevflareConfig } from '../../../src/config'
import { __resetDurableObjectBundleCache } from '../../../src/test/durable-object-bundle-cache'
import { buildDurableObjectGateway } from '../../../src/test/simple-context-durable-objects'
import { createTrackedTempDirectories } from '../../helpers/tracked-temp-directories'

const tempDirectories = createTrackedTempDirectories()

afterAll(() => {
	tempDirectories.cleanup()
})

beforeEach(() => {
	__resetDurableObjectBundleCache()
})

const config: DevflareConfig = {
	name: 'container-gateway-project',
	compatibilityDate: '2026-09-29',
	bindings: {
		durableObjects: {
			BUILDER: { className: 'Builder' },
			COUNTER: { className: 'Counter' }
		}
	}
} as DevflareConfig

/**
 * A project whose container-backed Durable Object module also exports the
 * `WorkerEntrypoint` its outbound intercepts target, beside a plain Durable
 * Object module that exports one too.
 */
function createProject(): string {
	const projectDir = tempDirectories.create('devflare-container-gateway-')
	mkdirSync(join(projectDir, 'src'), { recursive: true })
	writeFileSync(
		join(projectDir, 'src', 'do.builder.ts'),
		[
			"import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'",
			'export class OutboundHandler extends WorkerEntrypoint {',
			"	fetch() { return new Response('intercepted') }",
			'}',
			'export class Builder extends DurableObject {',
			"	ping() { return 'pong' }",
			'}',
			''
		].join('\n')
	)
	writeFileSync(
		join(projectDir, 'src', 'do.counter.ts'),
		[
			"import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'",
			'export class CounterSideEntrypoint extends WorkerEntrypoint {}',
			'export class Counter extends DurableObject {}',
			''
		].join('\n')
	)
	return projectDir
}

/** The names a bundled gateway script lists in its `export { … }` statements. */
function exportedNames(script: string): string[] {
	return [...script.matchAll(/export\s*\{([^}]*)\}/g)].flatMap((match) =>
		match[1]
			.split(',')
			.map(
				(name) =>
					name
						.trim()
						.split(/\s+as\s+/)
						.pop() ?? ''
			)
			.filter(Boolean)
	)
}

describe('test gateway exports for durable_object containers', () => {
	test('exports the WorkerEntrypoint beside a container-backed class, so ctx.exports can reach it', async () => {
		const projectDir = createProject()
		const gateway = await buildDurableObjectGateway(config, projectDir, null, new Set(['Builder']))

		const names = exportedNames(gateway.script)
		expect(names).toContain('Builder')
		expect(names).toContain('OutboundHandler')
		expect(names).not.toContain('CounterSideEntrypoint')
	})

	test('exports only Durable Object classes when no class has a container', async () => {
		const projectDir = createProject()
		const gateway = await buildDurableObjectGateway(config, projectDir, null)

		const names = exportedNames(gateway.script)
		expect(names).toContain('Builder')
		expect(names).not.toContain('OutboundHandler')
	})
})
