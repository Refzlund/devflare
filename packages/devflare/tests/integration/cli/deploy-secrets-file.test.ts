import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { runBuildCommand } from '../../../src/cli/commands/build'
import { runDeployCommand } from '../../../src/cli/commands/deploy'
import { clearDependencies, setDependencies } from '../../../src/cli/dependencies'
import { type CliResult, parseArgs } from '../../../src/cli/index'
import { createLogger, renderMessages } from '../../helpers/mock-logger'
import {
	cloudflareApiResponse,
	createCliDependencies,
	createProcessRunner,
	type ExecInvocation,
	successResult
} from './build-deploy-worker-only.test-utils'

const VERSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SECRET_VALUE = 'value-that-must-not-be-printed'

describe('deploy --secrets-file', () => {
	let projectDir: string
	let executions: ExecInvocation[]
	let logger: ReturnType<typeof createLogger>
	const originalFetch = globalThis.fetch
	const originalToken = process.env.CLOUDFLARE_API_TOKEN
	const originalMetadataPath = process.env.DEVFLARE_DEPLOY_METADATA_PATH

	beforeEach(async () => {
		projectDir = mkdtempSync(join(tmpdir(), 'devflare-deploy-secrets-file-'))
		executions = []
		logger = createLogger()
		process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token'
		// A named preview looks up the account's workers.dev name.
		globalThis.fetch = (async () =>
			cloudflareApiResponse({ subdomain: 'demo' })) as unknown as typeof fetch
		process.env.DEVFLARE_DEPLOY_METADATA_PATH = join(projectDir, 'metadata.json')

		await mkdir(join(projectDir, 'src'))
		await writeFile(
			join(projectDir, 'package.json'),
			JSON.stringify({ name: 'deploy-secrets-file-tests', type: 'module' })
		)
		await writeFile(
			join(projectDir, 'devflare.config.ts'),
			`export default {
				name: 'demo-worker',
				accountId: 'acc_123',
				compatibilityDate: '2026-04-12',
				files: { fetch: 'src/fetch.ts' }
			}`
		)
		await writeFile(
			join(projectDir, 'src', 'fetch.ts'),
			`export async function fetch(): Promise<Response> { return new Response('ok') }`
		)
		await writeFile(
			join(projectDir, 'production.secrets.json'),
			JSON.stringify({ API_KEY: SECRET_VALUE })
		)

		setDependencies(
			createCliDependencies(
				createProcessRunner(
					(_command, args) =>
						args[0] === 'wrangler'
							? successResult(`Worker Version ID: ${VERSION_ID}`)
							: successResult(),
					executions
				)
			)
		)
	})

	afterEach(async () => {
		restoreVariable('CLOUDFLARE_API_TOKEN', originalToken)
		restoreVariable('DEVFLARE_DEPLOY_METADATA_PATH', originalMetadataPath)
		globalThis.fetch = originalFetch
		clearDependencies()
		await rm(projectDir, { recursive: true, force: true })
	})

	/** Runs the deploy as the command line would, from the project directory. */
	async function deploy(...argv: string[]): Promise<CliResult> {
		return runDeployCommand(parseArgs(['deploy', ...argv]), logger as never, { cwd: projectDir })
	}

	/** The Wrangler calls that carried the option, as `<subcommand>` → the path. */
	function secretsFileCalls(): Array<[string, string | undefined]> {
		return executions
			.filter(({ args }) => args.includes('--secrets-file'))
			.map(({ args }) => [
				args.slice(1, args.indexOf('--config')).join(' '),
				args[args.indexOf('--secrets-file') + 1]
			])
	}

	test.each([
		['a production deploy', ['--prod'], 'deploy'],
		['a preview upload', ['--preview'], 'versions upload'],
		['a named preview', ['--preview', 'next'], 'deploy'],
		['a prepared build', ['--prod', '--build', '.devflare/build'], 'deploy'],
		['a gradual rollout, on the upload alone', ['--prod', '--percentage', '10'], 'versions upload']
	])('goes to Wrangler as an absolute path with %s', async (_name, target, subcommand) => {
		if (target.includes('--build')) {
			expect(
				(
					await runBuildCommand({ command: 'build', args: [], options: {} }, logger as never, {
						cwd: projectDir
					})
				).exitCode
			).toBe(0)
		}
		const result = await deploy(...target, '--secrets-file', './production.secrets.json')

		expect(result.exitCode).toBe(0)
		expect(secretsFileCalls()).toEqual([[subcommand, join(projectDir, 'production.secrets.json')]])
	})

	test('says what happened to the secrets, and prints or records no value', async () => {
		const result = await deploy('--prod', '--secrets-file', 'production.secrets.json')

		const messages = renderMessages(logger).join('\n')
		expect(messages).toContain('wrangler secret delete <NAME> --name demo-worker')

		const metadata = await readFile(join(projectDir, 'metadata.json'), 'utf8')
		expect(metadata).toContain(VERSION_ID)
		for (const text of [messages, metadata, JSON.stringify(executions), String(result.output)]) {
			expect(text).not.toContain(SECRET_VALUE)
		}
	})

	test('names the version-level command after an upload that deployed nothing', async () => {
		await deploy('--preview', '--secrets-file', 'production.secrets.json')

		expect(renderMessages(logger).join('\n')).toContain(
			'wrangler versions secret delete <NAME> --name demo-worker'
		)
	})

	test('is not passed when it was not asked for', async () => {
		expect((await deploy('--prod')).exitCode).toBe(0)
		expect(secretsFileCalls()).toEqual([])
		// The control: Wrangler did run.
		expect(executions.some(({ args }) => args[1] === 'deploy')).toBe(true)
	})

	test('a dry run names the file and uploads nothing', async () => {
		const result = await deploy('--prod', '--dry-run', '--secrets-file', 'production.secrets.json')

		expect(result.exitCode).toBe(0)
		expect(executions).toEqual([])
		const messages = renderMessages(logger).join('\n')
		expect(messages).toContain(`secrets in ${join(projectDir, 'production.secrets.json')}`)
		expect(messages).not.toContain(SECRET_VALUE)
	})

	test.each([
		['a file that is not there', ['--secrets-file', 'missing.json'], 'missing.json'],
		['a directory', ['--secrets-file', 'src'], 'is not a file'],
		['no path', ['--secrets-file'], 'needs a path'],
		// The command line ignores what it does not know, so these would go up without the secrets.
		['the `=` form', ['--secrets-file=x.json'], 'with a space'],
		['a misspelt option', ['--secret-file', 'production.secrets.json'], '--secrets-file <path>'],
		['a camel-cased option', ['--secretsFile', 'production.secrets.json'], '--secrets-file <path>']
	])('refuses %s before anything is built or uploaded', async (_name, option, reason) => {
		const result = await deploy('--prod', ...option)

		expect(result.exitCode).toBe(1)
		expect(executions).toEqual([])
		expect(existsSync(join(projectDir, '.devflare'))).toBe(false)
		expect(renderMessages(logger).join('\n')).toContain(reason)
	})
})

/** Puts an environment variable back to what it was, unset included. */
function restoreVariable(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name]
	} else {
		process.env[name] = value
	}
}
