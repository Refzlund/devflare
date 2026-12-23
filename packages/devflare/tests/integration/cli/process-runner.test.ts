import { describe, expect, test } from 'bun:test'
import { createRealDependencies } from '../../../src/cli/dependencies'

describe('the real process runner', () => {
	test('gives the code a program ended with, when asked not to throw', async () => {
		const { exec } = await createRealDependencies()
		const run = (script: string) => exec.exec('node', ['-e', script], { reject: false })
		expect((await run('process.exitCode = 3')).exitCode).toBe(3)
		expect((await run('')).exitCode).toBe(0)
	}, 30_000)

	test('a program that never started has not succeeded', async () => {
		const { exec } = await createRealDependencies()
		const result = await exec.exec('node', ['-e', ''], {
			reject: false,
			stdio: 'inherit',
			cwd: 'no-such-folder'
		})
		expect(result.exitCode).toBe(1)
		expect(result.stderr).toContain('no-such-folder')
	}, 30_000)
})
