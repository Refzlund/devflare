import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDeployCommand } from '../../../src/cli/commands/deploy'
import { clearDependencies, type ExecResult, setDependencies } from '../../../src/cli/dependencies'
import { createLogger, renderMessages } from '../../helpers/mock-logger'
import {
	captureDeployEnvironmentSnapshot,
	cloudflareApiResponse,
	createCliDependencies,
	createProcessRunner,
	type ExecInvocation,
	restoreDeployEnvironmentSnapshot,
	successResult,
	TEST_ACCOUNT_ID
} from './build-deploy-worker-only.test-utils'

/*
	The deploy command's half of "Email Routing to a Worker waits for the upload".

	The reconciler's half is graded in `tests/unit/config/deploy-zones.test.ts`. What only this file
	can see is the ORDER against the real upload: Cloudflare refuses a route naming a Worker that does
	not exist yet, so the first deploy of an app routing mail to itself failed in preparation before
	Wrangler ever ran. Every case records one timeline — zone writes from the Cloudflare mock, the
	upload from the process runner — and reads the order off it.
*/

const VERSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

/** The Cloudflare error a first deploy actually hit, as the API returns it. */
function workerScriptNotFound(): Response {
	return new Response(
		JSON.stringify({
			success: false,
			errors: [{ code: 2016, message: 'Workers Script Info not found' }],
			messages: [],
			result: null
		}),
		{ status: 404, headers: { 'Content-Type': 'application/json' } }
	)
}

/**
 * @description Answer the zone calls of a zone with routing on, no rules, and Cloudflare's default
 * catch-all (drop, disabled) — the state a first deploy meets — recording every write.
 *
 * @param timeline - receives `POST rule <action>` and `PUT catch_all <action>` as the writes arrive.
 * @param options.catchAllFails - answer the catch-all write with error 2016, as for a missing Worker.
 */
function mockZone(timeline: string[], options: { catchAllFails?: boolean } = {}): void {
	globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
		const method = init?.method ?? 'GET'
		const url = String(input)
		const body = init?.body ? JSON.parse(String(init.body)) : undefined

		if (url.includes('/zones?name=example.com')) {
			return cloudflareApiResponse([{ id: 'zone_1', name: 'example.com' }])
		}
		if (method === 'GET' && url.endsWith('/zones/zone_1/email/routing')) {
			return cloudflareApiResponse({ enabled: true, status: 'ready' })
		}
		if (method === 'GET' && url.includes('/email/routing/addresses')) {
			return cloudflareApiResponse([
				{ tag: 'da_1', email: 'someone@example.net', verified: '2026-01-01T00:00:00Z' }
			])
		}
		if (method === 'GET' && url.includes('/zones/zone_1/email/routing/rules/catch_all')) {
			return cloudflareApiResponse({
				enabled: false,
				matchers: [{ type: 'all' }],
				actions: [{ type: 'drop' }]
			})
		}
		if (method === 'GET' && url.includes('/zones/zone_1/email/routing/rules')) {
			return cloudflareApiResponse([])
		}
		if (method === 'POST' && url.endsWith('/zones/zone_1/email/routing/rules')) {
			timeline.push(`POST rule ${body?.actions?.[0]?.type}`)
			return cloudflareApiResponse(body)
		}
		if (method === 'PUT' && url.endsWith('/zones/zone_1/email/routing/rules/catch_all')) {
			timeline.push(`PUT catch_all ${body?.actions?.[0]?.type}`)
			return options.catchAllFails ? workerScriptNotFound() : cloudflareApiResponse(body)
		}

		throw new Error(`Unexpected Cloudflare request: ${method} ${url}`)
	}) as unknown as typeof fetch
}

/**
 * @description Install a process runner whose `wrangler deploy` records itself on the timeline.
 *
 * @param timeline - receives `upload` when Wrangler is asked to deploy.
 * @param upload - what that Wrangler run returns.
 * @returns the captured executions.
 */
function installWrangler(timeline: string[], upload: ExecResult): ExecInvocation[] {
	const executions: ExecInvocation[] = []
	setDependencies(
		createCliDependencies(
			createProcessRunner((command, args) => {
				if (command === 'bunx' && args[0] === 'wrangler' && args[1] === 'deploy') {
					timeline.push('upload')
					return upload
				}
				return successResult()
			}, executions)
		)
	)
	return executions
}

describe('deploy — Email Routing to a Worker is set after the upload', () => {
	const originalEnvironment = captureDeployEnvironmentSnapshot()
	let projectDir = ''

	beforeEach(async () => {
		process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token'
		delete process.env.DEVFLARE_VERIFY_DEPLOYMENT
		projectDir = mkdtempSync(join(tmpdir(), 'devflare-deploy-email-order-'))
		await writeFile(
			join(projectDir, 'package.json'),
			JSON.stringify({ name: 'deploy-email-order-tests', type: 'module' }, null, '\t')
		)
		await mkdir(join(projectDir, 'src'), { recursive: true })
		// The consumer's shape: two forwards and a catch-all handing everything else to ITSELF.
		await writeFile(
			join(projectDir, 'devflare.config.ts'),
			`
			export default {
				name: 'demo-emailing',
				accountId: '${TEST_ACCOUNT_ID}',
				compatibilityDate: '2026-04-12',
				files: { fetch: 'src/fetch.ts' },
				zones: {
					'example.com': {
						emailRouting: {
							rules: [{ to: 'press@example.com', forward: ['someone@example.net'] }],
							catchAll: { worker: 'demo-emailing' }
						}
					}
				}
			}
		`
		)
		await writeFile(
			join(projectDir, 'src', 'fetch.ts'),
			`
			export async function fetch(): Promise<Response> {
				return new Response('ok')
			}
		`
		)
	})

	afterEach(async () => {
		clearDependencies()
		restoreDeployEnvironmentSnapshot(originalEnvironment)
		await rm(projectDir, { recursive: true, force: true })
	})

	/** Run `devflare deploy --prod`, with any extra options. */
	async function deploy(
		logger: ReturnType<typeof createLogger>,
		extra: Record<string, unknown> = {}
	) {
		return runDeployCommand(
			{ command: 'deploy', args: [], options: { prod: true, ...extra } },
			logger as never,
			{ cwd: projectDir }
		)
	}

	test('the forward rule is written before the upload and the worker catch-all after it', async () => {
		// Mutant: moving the catch-all back into preparation puts `PUT catch_all worker` ahead of
		// `upload` — the order that made the first deploy fail.
		const timeline: string[] = []
		mockZone(timeline)
		installWrangler(timeline, successResult(`Worker Version ID: ${VERSION_ID}`))
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(0)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'PUT catch_all worker'])
		expect(renderMessages(logger).join('\n')).toContain(
			'Provisioned after the upload: Email catch-all (zone example.com) — set to worker'
		)
	})

	test('a failed upload never attempts the worker route', async () => {
		// Mutant: running the after-upload step before the exit-code check (or regardless of it).
		const timeline: string[] = []
		mockZone(timeline)
		installWrangler(timeline, {
			exitCode: 1,
			stdout: '',
			stderr: 'upload failed',
			failed: true,
			killed: false
		})

		const result = await deploy(createLogger())

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload'])
	})

	test('a route that fails AFTER a good upload fails the deploy, saying the Worker shipped', async () => {
		// An operator told only "Deployment failed" would believe nothing changed, while the Worker is
		// live. Mutant: swallowing the step's error into a warning exits 0 here.
		const timeline: string[] = []
		mockZone(timeline, { catchAllFails: true })
		installWrangler(timeline, successResult(`Worker Version ID: ${VERSION_ID}`))
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'PUT catch_all worker'])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain(`"demo-emailing" WAS uploaded (version ${VERSION_ID})`)
		expect(output).toContain('Email catch-all (zone example.com) failed')
		expect(output).toContain('Workers Script Info not found')
		expect(output).not.toContain('Deployed successfully')
	})

	test('--dry-run lists the worker route as after the upload, and writes nothing', async () => {
		// Mutant: dropping the after-upload step from the dry-run plan leaves the catch-all unlisted.
		const timeline: string[] = []
		mockZone(timeline)
		const executions = installWrangler(timeline, successResult())
		const logger = createLogger()

		const result = await deploy(logger, { 'dry-run': true })

		expect(result.exitCode).toBe(0)
		expect(timeline).toEqual([])
		expect(executions).toEqual([])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain('Email rule press@example.com (zone example.com)')
		expect(output).toContain(
			'Email catch-all (zone example.com) — set to worker — after the upload'
		)
	})
})
