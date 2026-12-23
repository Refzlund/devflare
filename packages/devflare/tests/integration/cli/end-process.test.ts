import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'pathe'

// Under Node, because that is what the published `devflare` runs on, and what aborted.

let folder: string
let server: ReturnType<typeof Bun.serve>
beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), 'devflare-end-process-'))
	server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') })
})
afterAll(async () => {
	await server.stop(true)
	await rm(folder, { recursive: true, force: true })
})

/** Run a script under Node that ends itself with `endProcess`. */
async function runUnderNode(name: string, lines: string[]) {
	const helper = pathToFileURL(join(import.meta.dir, '../../../src/cli/end-process.ts')).href
	const file = join(folder, `${name}.mjs`)
	await writeFile(file, [`import { endProcess } from '${helper}'`, ...lines].join('\n'))

	const child = spawn('node', ['--experimental-strip-types', file], { windowsHide: true })
	let output = ''
	child.stdout.on('data', (chunk) => {
		output += chunk
	})
	child.stderr.on('data', (chunk) => {
		output += chunk
	})
	const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
	return { code, output }
}

describe('endProcess', () => {
	// Node 25 on Windows aborts when `process.exit()` comes right after an answer from the internet. A
	// local server doesn't provoke it, so this asks for the cause: that nobody calls it.
	const watched = [
		'const exit = process.exit',
		"process.exit = (code) => { console.log('cut off'); exit(code) }"
	]

	test('with nothing left to do, Node ends by itself with the code', async () => {
		for (const wanted of [0, 3]) {
			const { code, output } = await runUnderNode(`after-fetch-${wanted}`, [
				...watched,
				`await (await fetch('${server.url}')).text()`,
				"console.log('worked')",
				`endProcess(${wanted})`
			])
			expect(output).toContain('worked')
			expect(output).not.toContain('cut off')
			expect(code).toBe(wanted)
		}
	}, 30_000)

	test('something left open does not keep the process alive', async () => {
		const { code, output } = await runUnderNode('left-open', [
			...watched,
			'setInterval(() => {}, 1000)',
			'endProcess(3)'
		])
		expect(output).toContain('cut off')
		expect(code).toBe(3)
	}, 30_000)

	test('the published program ends that way', async () => {
		const program = await Bun.file(join(import.meta.dir, '../../../bin/devflare.js')).text()
		expect(program).toContain('endProcess(result.exitCode)')
		expect(program).not.toContain('process.exit')
	})
})
