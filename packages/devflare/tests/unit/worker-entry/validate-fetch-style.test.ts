// =============================================================================
// Build/dev-time fetch handler style validation tests
// =============================================================================

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
	type ValidateFetchHandlerStyleOptions,
	validateFetchHandlerStyle
} from '../../../src/worker-entry/validate-fetch-style'

const tempDirs: string[] = []

function writeFetchModule(source: string): string {
	const dir = mkdtempSync(join(tmpdir(), 'devflare-fetch-style-'))
	tempDirs.push(dir)
	const filePath = join(dir, `fetch-${Math.random().toString(36).slice(2)}.ts`)
	writeFileSync(filePath, source)
	return filePath
}

/**
 * Validate a module and collect what the check reported instead of deciding.
 */
async function validate(
	filePath: string,
	options: ValidateFetchHandlerStyleOptions = {}
): Promise<string[]> {
	const warnings: string[] = []
	await validateFetchHandlerStyle(filePath, {
		...options,
		onWarning: (message) => warnings.push(message)
	})
	return warnings
}

/**
 * Accepted means CHECKED and accepted: a module that never loaded is not refused either.
 */
async function expectAccepted(filePath: string): Promise<void> {
	expect(await validate(filePath)).toEqual([])
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

describe('validateFetchHandlerStyle — fires', () => {
	test('throws for an unmarked 2-arg fetch export at build/dev time', async () => {
		const filePath = writeFetchModule(
			`export const fetch = (request: any, env: any) => new Response('ok')\n`
		)

		await expect(validateFetchHandlerStyle(filePath)).rejects.toThrow(
			/Ambiguous 2-argument fetch handler/
		)
	})

	test('throws for an unmarked 2-arg default fetch export', async () => {
		const filePath = writeFetchModule(
			`const handler = (request: any, env: any) => new Response('ok')\nexport default handler\n`
		)

		await expect(validateFetchHandlerStyle(filePath)).rejects.toThrow(
			/Ambiguous 2-argument fetch handler/
		)
	})

	test('throws for a 2-arg fetch inside a default worker object (parity with runtime)', async () => {
		// A `fetch(request, env)` with only 2 args is ambiguous in devflare's
		// model, so the runtime rejects it today; the build check fires earlier
		// for the exact same case. (A 3-arg worker object is the idiomatic form
		// and is accepted — see the no-false-positive suite below.)
		const filePath = writeFetchModule(
			`export default { fetch: (request: any, env: any) => new Response('ok') }\n`
		)

		await expect(validateFetchHandlerStyle(filePath)).rejects.toThrow(
			/Ambiguous 2-argument fetch handler/
		)
	})

	// Neither Bun nor Node can import `cloudflare:workers`, so importing the source
	// file left the most ordinary Durable Object worker unchecked on both.
	test('throws for a module that also exports a Durable Object class', async () => {
		const filePath = writeFetchModule(
			`import { DurableObject, env } from 'cloudflare:workers'\n` +
				`import { NonRetryableError } from 'cloudflare:workflows'\n` +
				`import { connect } from 'cloudflare:sockets'\n` +
				'const region = env.REGION\n' +
				'class Fault extends NonRetryableError {}\n' +
				'export class Room extends DurableObject {}\n' +
				'export const fetch = (request: any, env: any) => new Response(String([region, Fault, connect]))\n'
		)

		await expect(validate(filePath)).rejects.toThrow(/Ambiguous 2-argument fetch handler/)
	})

	test('throws for a handler imported from a sibling without its extension', async () => {
		const siblingPath = writeFetchModule(
			`export const fetch = (request: any, env: any) => new Response('ok')\n`
		)
		const filePath = join(dirname(siblingPath), 'entry.ts')
		writeFileSync(filePath, `export { fetch } from './${basename(siblingPath, '.ts')}'\n`)

		await expect(validate(filePath)).rejects.toThrow(/Ambiguous 2-argument fetch handler/)
	})

	test("bundles the module with the config's own rolldown options", async () => {
		const targetPath = writeFetchModule(
			`export const fetch = (request: any, env: any) => new Response('ok')\n`
		)
		const filePath = writeFetchModule(`export { fetch } from '#handler'\n`)

		await expect(
			validateFetchHandlerStyle(filePath, {
				rolldownOptions: { resolve: { alias: { '#handler': targetPath } } }
			})
		).rejects.toThrow(/Ambiguous 2-argument fetch handler/)
	})
})

describe('validateFetchHandlerStyle — what a module may lean on', () => {
	// Vite builds `import.meta.env` in; a guess that picked the other branch would
	// refuse a worker that works.
	test('reads import.meta.env as a production build does', async () => {
		const filePath = writeFetchModule(
			'const accepted = (event: any) => new Response("ok")\n' +
				'const ambiguous = (request: any, env: any) => new Response("ok")\n' +
				'export const fetch = import.meta.env.PROD ? accepted : ambiguous\n'
		)

		await expectAccepted(filePath)
	})

	test("leaves a config's own define for import.meta.url alone", async () => {
		const filePath = writeFetchModule(
			'export const fetch = (request: any, env: any) => new Response(import.meta.url)\n'
		)

		await expect(
			validate(filePath, {
				rolldownOptions: { transform: { define: { 'import.meta.url': '"https://example.com/"' } } }
			})
		).rejects.toThrow(/Ambiguous 2-argument fetch handler/)
	})
})

describe('validateFetchHandlerStyle — a module devflare cannot load', () => {
	const ambiguousHandler = `export const fetch = (request: any, env: any) => new Response('ok')\n`

	test('is not refused, and the warning names the file, the reason and what to declare', async () => {
		const filePath = writeFetchModule(
			`throw new Error('needs a real binding')\n${ambiguousHandler}`
		)

		const warnings = await validate(filePath)

		expect(warnings).toHaveLength(1)
		expect(warnings[0]).toContain(basename(filePath))
		expect(warnings[0]).toContain('needs a real binding')
		expect(warnings[0]).toContain("defineFetchHandler(fn, { style: 'worker' })")
		expect(warnings[0]).toContain("defineFetchHandler(fn, { style: 'resolve' })")
	})

	test('warns on the console when the caller takes no warnings', async () => {
		const filePath = writeFetchModule(`throw new Error('needs a real binding')\n`)
		const warn = spyOn(console, 'warn').mockImplementation(() => {})

		try {
			await validateFetchHandlerStyle(filePath)
			expect(warn).toHaveBeenCalledTimes(1)
			expect(warn.mock.calls[0]?.[0]).toContain('needs a real binding')
		} finally {
			warn.mockRestore()
		}
	})

	test('warns when an import cannot be resolved', async () => {
		const filePath = writeFetchModule(`import './not-there'\n${ambiguousHandler}`)

		const [warning, ...others] = await validate(filePath)

		expect(warning).toContain('not-there')
		// The bundler colours its messages; a log or a CI page should not have to.
		expect(warning).not.toContain('\u001b')
		expect(others).toEqual([])
	})

	// The module runs in a thread of its own, so what it does there stays there.
	test('warns when the module ends its process instead of loading', async () => {
		const filePath = writeFetchModule(`process.exit(3)\n${ambiguousHandler}`)

		expect(await validate(filePath)).toEqual([expect.stringContaining('never finished loading')])
	})

	test('is unaffected by a rejection the module leaves unhandled', async () => {
		const filePath = writeFetchModule(
			`void Promise.reject(new Error('left behind'))\n` +
				`export const fetch = (event: any) => new Response('ok')\n`
		)

		await validate(filePath)
		// Long enough for a leaked rejection to reach this process.
		await Bun.sleep(50)
	})

	test('a build checks and warns every time', async () => {
		const filePath = writeFetchModule(`throw new Error('needs a real binding')\n`)
		expect(await validate(filePath)).toHaveLength(1)
		expect(await validate(filePath)).toHaveLength(1)

		writeFileSync(filePath, ambiguousHandler)
		await expect(validate(filePath)).rejects.toThrow(/Ambiguous 2-argument fetch handler/)
	})

	test('a dev server warns once, but is refused until the handler is repaired', async () => {
		const unloadable = writeFetchModule(`throw new Error('needs a real binding')\n`)
		expect(await validate(unloadable, { once: true })).toHaveLength(1)
		expect(await validate(unloadable, { once: true })).toEqual([])

		const ambiguous = writeFetchModule(ambiguousHandler)
		const refusal = /Ambiguous 2-argument fetch handler/
		await expect(validate(ambiguous, { once: true })).rejects.toThrow(refusal)
		await expect(validate(ambiguous, { once: true })).rejects.toThrow(refusal)

		writeFileSync(ambiguous, `export const fetch = (event: any) => new Response('ok')\n`)
		expect(await validate(ambiguous, { once: true })).toEqual([])
	})

	test('leaves no bundle behind, whether the module loads or not', async () => {
		const loads = writeFetchModule(`export const fetch = (event: any) => new Response('ok')\n`)
		const fails = writeFetchModule(`throw new Error('needs a real binding')\n`)
		await validate(loads)
		await validate(fails)

		for (const filePath of [loads, fails]) {
			const left = readdirSync(join(dirname(filePath), '.devflare', 'worker-entrypoints'))
			expect(left).toEqual([])
		}
	})
})

describe('validateFetchHandlerStyle — no false positives', () => {
	test('passes for a 1-arg fetch handler', async () => {
		const filePath = writeFetchModule(`export const fetch = (event: any) => new Response('ok')\n`)

		await expectAccepted(filePath)
	})

	test('passes for a 3-arg worker-style fetch handler', async () => {
		const filePath = writeFetchModule(
			`export const fetch = (request: any, env: any, ctx: any) => new Response('ok')\n`
		)

		await expectAccepted(filePath)
	})

	test('passes for a 2-arg handler marked via defineFetchHandler({ style: worker })', async () => {
		const filePath = writeFetchModule(
			`import { defineFetchHandler } from '${runtimeImportSpecifier()}'\n` +
				`export const fetch = defineFetchHandler((request: any, env: any) => new Response('ok'), { style: 'worker' })\n`
		)

		await expectAccepted(filePath)
	})

	test('passes for a 2-arg handler marked via defineFetchHandler({ style: resolve })', async () => {
		const filePath = writeFetchModule(
			`import { defineFetchHandler } from '${runtimeImportSpecifier()}'\n` +
				`export const handle = defineFetchHandler((event: any, resolve: any) => resolve(event), { style: 'resolve' })\n`
		)

		await expectAccepted(filePath)
	})

	test('passes for a sequence(...) composition', async () => {
		const filePath = writeFetchModule(
			`import { sequence } from '${runtimeImportSpecifier()}'\n` +
				'export const handle = sequence(\n' +
				'  async (event: any, resolve: any) => resolve(event),\n' +
				`  async (event: any) => new Response('ok')\n` +
				')\n'
		)

		await expectAccepted(filePath)
	})

	test('passes for an idiomatic 3-arg export default { fetch } worker object', async () => {
		const filePath = writeFetchModule(
			`export default { fetch: (request: any, env: any, ctx: any) => new Response('ok') }\n`
		)

		await expectAccepted(filePath)
	})

	test('is a no-op when there is no fetch surface path', async () => {
		await expect(validateFetchHandlerStyle(null)).resolves.toBeUndefined()
	})

	test('skips framework build-artifact paths without importing them', async () => {
		// A path under a known build-output prefix is never inspected, even if a
		// (here non-existent) file would otherwise be an unmarked 2-arg handler.
		await expect(validateFetchHandlerStyle('dist/_worker.js')).resolves.toBeUndefined()
	})

	test('is a no-op for a module with no fetch export', async () => {
		const filePath = writeFetchModule('export const unrelated = 1\n')

		await expectAccepted(filePath)
	})
})

/**
 * Resolve a runtime import specifier usable from a temp file outside the
 * package tree (an absolute path to the runtime barrel source).
 */
function runtimeImportSpecifier(): string {
	const runtimeIndex = join(import.meta.dir, '..', '..', '..', 'src', 'runtime', 'index.ts')
	return runtimeIndex.replace(/\\/g, '/')
}
