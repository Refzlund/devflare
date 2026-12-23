// =============================================================================
// `devflare build` judges a fetch handler alike under Node and Bun
// =============================================================================
// An installed `devflare` runs under Node, this suite runs under Bun, and the
// two disagreed: Node could not import the fetch module, ignored that, and
// built a worker that fails every request. So each case runs the BUILT package
// in a process of each host.
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { cleanupTempDirs, ensurePackageBuilt } from '../helpers/built-devflare.helpers'

const TEST_TIMEOUT_MS = 120_000
const BIN = join(import.meta.dirname, '../../../bin/devflare.js')
const HOSTS = [
	['node', 'node'],
	['bun', process.execPath]
] as const

const tempDirs: string[] = []

/**
 * @description Builds a worker with one Durable Object from a fetch module's source.
 * @param executable - the host that runs the CLI
 * @param workerSource - the source of `src/worker.ts`, which may import `./helper` and `./legacy.cjs`
 * @returns the CLI's exit code and everything it printed
 */
async function build(
	executable: string,
	workerSource: string
): Promise<{ exitCode: number; output: string }> {
	const projectDir = await mkdtemp(join(tmpdir(), 'devflare-build-style-'))
	tempDirs.push(projectDir)
	await mkdir(join(projectDir, 'src'))
	await Promise.all([
		writeFile(
			join(projectDir, 'package.json'),
			JSON.stringify({ name: 'build-style-test', private: true, type: 'module' })
		),
		writeFile(
			join(projectDir, 'devflare.config.ts'),
			`export default {
	name: 'build-style-test',
	compatibilityDate: '2026-04-28',
	files: { fetch: 'src/worker.ts', durableObjects: 'src/room.ts', routes: false, transport: null },
	bindings: { durableObjects: { ROOM: 'Room' } },
	migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }]
}`
		),
		writeFile(
			join(projectDir, 'src', 'room.ts'),
			`import { DurableObject } from 'cloudflare:workers'\nexport class Room extends DurableObject {}\n`
		),
		writeFile(join(projectDir, 'src', 'helper.ts'), `export const greeting: string = 'hello'\n`),
		writeFile(
			join(projectDir, 'src', 'legacy.cjs'),
			`exports.Emitter = require('events').EventEmitter\n`
		),
		writeFile(join(projectDir, 'src', 'worker.ts'), workerSource)
	])

	const cli = Bun.spawn([executable, BIN, 'build'], {
		cwd: projectDir,
		env: { ...process.env, NO_COLOR: '1' },
		stdout: 'pipe',
		stderr: 'pipe'
	})
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(cli.stdout).text(),
		new Response(cli.stderr).text(),
		cli.exited
	])
	return { exitCode, output: `${stdout}\n${stderr}` }
}

beforeAll(ensurePackageBuilt, TEST_TIMEOUT_MS)

afterAll(async () => {
	await cleanupTempDirs(tempDirs)
})

describe.each(HOSTS)('devflare build under %s', (_name, executable) => {
	test(
		'refuses a two-argument handler that declares no style',
		async () => {
			const { exitCode, output } = await build(
				executable,
				`import { greeting } from './helper'
export async function fetch(request: Request, env: unknown): Promise<Response> {
	return new Response(greeting)
}`
			)

			expect(output).toContain('Ambiguous 2-argument fetch handler')
			expect(exitCode).toBe(1)
		},
		TEST_TIMEOUT_MS
	)

	// Bun has `self`, and `require` and `import.meta.env` in an ES module. Node has none of them.
	test(
		'refuses it in a module that leans on what only one host has',
		async () => {
			const { exitCode, output } = await build(
				executable,
				`import { Emitter } from './legacy.cjs'
const isDev = import.meta.env.DEV
const emitter = new Emitter()
self.addEventListener('unhandledrejection', () => {})
export async function fetch(request: Request, env: unknown): Promise<Response> {
	return new Response(String([isDev, emitter]))
}`
			)

			expect(output).toContain('Ambiguous 2-argument fetch handler')
			expect(exitCode).toBe(1)
		},
		TEST_TIMEOUT_MS
	)

	test(
		'builds the same handler once it declares its style, without a remark',
		async () => {
			const { exitCode, output } = await build(
				executable,
				`import { defineFetchHandler } from 'devflare/runtime'
import { greeting } from './helper'
export const fetch = defineFetchHandler(
	async (request: Request, env: unknown): Promise<Response> => new Response(greeting),
	{ style: 'worker' }
)`
			)

			expect(output).toContain('Build complete!')
			expect(output).not.toContain('Could not check')
			expect(exitCode).toBe(0)
		},
		TEST_TIMEOUT_MS
	)

	test(
		'builds a module it cannot load, and says so',
		async () => {
			const { exitCode, output } = await build(
				executable,
				`import { env } from 'cloudflare:workers'
console.log('printed by the module')
const statement = env.DB.prepare('select 1')
export async function fetch(request: Request, env: unknown): Promise<Response> {
	return new Response(String(statement))
}`
			)

			expect(output).toContain('Could not check the fetch handler in src/worker.ts')
			expect(output).toContain('defineFetchHandler(fn')
			expect(output).not.toContain('printed by the module')
			expect(output).toContain('Build complete!')
			expect(exitCode).toBe(0)
		},
		TEST_TIMEOUT_MS
	)
})
