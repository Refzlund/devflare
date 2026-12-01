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
	createWorkerDeployment,
	createWorkerDeploymentsList,
	createWorkerVersionDetail,
	createWorkerVersionsList,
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
	upload and the traffic split from the process runner — and reads the order off it.
*/

const VERSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const WAITING_ROUTE = 'Email catch-all for example.com → Worker demo-emailing'

/** A Wrangler run that failed. */
function failedRun(stderr: string): ExecResult {
	return { exitCode: 1, stdout: '', stderr, failed: true, killed: false }
}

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
 * @description Answer every Worker lookup with Cloudflare's "no such Worker", which is not retried.
 *
 * @param url - the request URL.
 * @returns the answer, or undefined for a URL that is not a Worker lookup.
 */
function noSuchWorker(url: string): Response | undefined {
	if (!url.includes('/workers/')) return undefined
	return new Response(
		JSON.stringify({
			success: false,
			errors: [{ code: 10007, message: 'This Worker does not exist on your account' }],
			messages: [],
			result: null
		}),
		{ status: 404, headers: { 'Content-Type': 'application/json' } }
	)
}

/**
 * @description Answer the Worker version and deployment lookups for a Worker whose only version is an
 * OLD one that is still live — what Cloudflare shows when an upload changed nothing.
 *
 * @param url - the request URL.
 * @returns the answer, or undefined for a URL that is not a Worker lookup.
 */
function reusedLiveVersion(url: string): Response | undefined {
	if (!url.includes('/workers/scripts/demo-emailing')) return undefined
	if (url.includes('/versions?page=1')) {
		return createWorkerVersionsList([
			createWorkerVersionDetail('version-existing', {
				createdOn: '2020-01-01T00:00:00.000Z',
				modifiedOn: '2020-01-01T00:00:00.000Z'
			})
		])
	}
	if (url.endsWith('/deployments')) {
		return createWorkerDeploymentsList([
			createWorkerDeployment('deployment-existing', 'version-existing', {
				createdOn: '2020-01-01T00:00:00.000Z'
			})
		])
	}
	return cloudflareApiResponse(createWorkerVersionDetail('version-existing'))
}

/**
 * @description Answer the zone calls of a zone with routing on, no rules, and Cloudflare's default
 * catch-all (drop, disabled) — the state a first deploy meets — recording every write.
 *
 * @param timeline - receives `POST rule <action>` and `PUT catch_all <action>` as the writes arrive.
 * @param options.catchAllFails - answer the catch-all write with error 2016, as for a missing Worker.
 * @param options.workers - answers Worker version lookups; anything it leaves unanswered throws.
 */
function mockZone(
	timeline: string[],
	options: { catchAllFails?: boolean; workers?: (url: string) => Response | undefined } = {}
): void {
	globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
		const method = init?.method ?? 'GET'
		const url = String(input)
		const body = init?.body ? JSON.parse(String(init.body)) : undefined

		const workerAnswer = options.workers?.(url)
		if (workerAnswer) return workerAnswer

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
 * @description Install a process runner whose Wrangler calls record themselves on the timeline.
 *
 * @param timeline - receives `upload` for `wrangler deploy` / `versions upload`, `rollout` for `versions deploy`.
 * @param results.upload - what the upload returns.
 * @param results.rollout - what the traffic split returns; succeeds when omitted.
 * @returns the captured executions.
 */
function installWrangler(
	timeline: string[],
	results: { upload: ExecResult; rollout?: ExecResult }
): ExecInvocation[] {
	const executions: ExecInvocation[] = []
	setDependencies(
		createCliDependencies(
			createProcessRunner((command, args) => {
				if (command !== 'bunx' || args[0] !== 'wrangler') return successResult()

				const isUpload = args[1] === 'deploy' || (args[1] === 'versions' && args[2] === 'upload')
				if (isUpload) {
					timeline.push('upload')
					return results.upload
				}
				if (args[1] === 'versions' && args[2] === 'deploy') {
					timeline.push('rollout')
					return results.rollout ?? successResult('split applied')
				}
				return successResult()
			}, executions)
		)
	)
	return executions
}

describe('deploy — Email Routing to a Worker is set after the upload', () => {
	const originalEnvironment = captureDeployEnvironmentSnapshot()
	const originalRetryDelay = process.env.DEVFLARE_EMAIL_ROUTE_RETRY_DELAY_MS
	let projectDir = ''

	beforeEach(async () => {
		process.env.CLOUDFLARE_API_TOKEN = 'cf_test_token'
		delete process.env.DEVFLARE_VERIFY_DEPLOYMENT
		delete process.env.DEVFLARE_REQUIRE_FRESH_PRODUCTION_DEPLOYMENT
		// Keep the version-lookup and 2016 retries instant.
		process.env.DEVFLARE_VERIFY_DEPLOYMENT_ATTEMPTS = '1'
		process.env.DEVFLARE_VERIFY_DEPLOYMENT_DELAY_MS = '0'
		process.env.DEVFLARE_EMAIL_ROUTE_RETRY_DELAY_MS = '0'
		projectDir = mkdtempSync(join(tmpdir(), 'devflare-deploy-email-order-'))
		await writeFile(
			join(projectDir, 'package.json'),
			JSON.stringify({ name: 'deploy-email-order-tests', type: 'module' }, null, '\t')
		)
		await mkdir(join(projectDir, 'src'), { recursive: true })
		// The consumer's shape: a forward and a catch-all handing everything else to ITSELF.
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
		if (originalRetryDelay === undefined) {
			delete process.env.DEVFLARE_EMAIL_ROUTE_RETRY_DELAY_MS
		} else {
			process.env.DEVFLARE_EMAIL_ROUTE_RETRY_DELAY_MS = originalRetryDelay
		}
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
		installWrangler(timeline, { upload: successResult(`Worker Version ID: ${VERSION_ID}`) })
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(0)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'PUT catch_all worker'])
		expect(renderMessages(logger).join('\n')).toContain(
			'Provisioned after the upload: Email catch-all (zone example.com) — set to worker'
		)
	})

	test('a failed upload never attempts the worker route, and names it as NOT set', async () => {
		// Preparation may already have rewritten MX records here, so "Deployment failed" alone would
		// hide a zone left half-done. Mutant: running the step regardless of the exit code.
		const timeline: string[] = []
		mockZone(timeline)
		installWrangler(timeline, { upload: failedRun('upload failed') })
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload'])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain('was NOT set, because the upload failed')
		expect(output).toContain(WAITING_ROUTE)
	})

	test('an exit 0 with no proof of an upload never attempts the worker route', async () => {
		// Wrangler exits 0 on runs that uploaded nothing. Mutant: running the step right after the
		// exit-code check, ahead of the upload-evidence check, sets the catch-all here.
		const timeline: string[] = []
		mockZone(timeline, { workers: noSuchWorker })
		installWrangler(timeline, { upload: successResult('') })
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload'])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain('was NOT set, because no upload could be proven')
		expect(output).toContain(WAITING_ROUTE)
	})

	test('a reused live version still gets its routes before a fresh deployment is refused', async () => {
		// Adding a worker rule changes nothing Wrangler uploads, so Cloudflare keeps the live version
		// and a fresh-deployment requirement refuses it — every run, forever, if the routes waited for
		// the success path. Mutant: removing the step from that branch leaves the catch-all unset.
		process.env.DEVFLARE_REQUIRE_FRESH_PRODUCTION_DEPLOYMENT = 'true'
		const timeline: string[] = []
		mockZone(timeline, { workers: reusedLiveVersion })
		installWrangler(timeline, { upload: successResult('') })
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'PUT catch_all worker'])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain('requires a fresh production deployment')
	})

	test('a percentage rollout splits traffic first, then sets the worker route', async () => {
		// Mutant: running the step ahead of the rollout puts `PUT catch_all worker` before `rollout`.
		const timeline: string[] = []
		mockZone(timeline)
		installWrangler(timeline, { upload: successResult(`Worker Version ID: ${VERSION_ID}`) })

		const result = await deploy(createLogger(), { percentage: '10' })

		expect(result.exitCode).toBe(0)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'rollout', 'PUT catch_all worker'])
	})

	test('a failed rollout skips the worker route and names it as NOT set', async () => {
		const timeline: string[] = []
		mockZone(timeline)
		installWrangler(timeline, {
			upload: successResult(`Worker Version ID: ${VERSION_ID}`),
			rollout: failedRun('split refused')
		})
		const logger = createLogger()

		const result = await deploy(logger, { percentage: '10' })

		expect(result.exitCode).toBe(1)
		expect(timeline).toEqual(['POST rule forward', 'upload', 'rollout'])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain('was NOT set, because the traffic split failed')
		expect(output).toContain(WAITING_ROUTE)
	})

	test('a route that fails AFTER a good upload fails the deploy, saying the Worker shipped', async () => {
		// An operator told only "Deployment failed" would believe nothing changed, while the Worker is
		// live. Mutant: swallowing the step's error into a warning exits 0 here.
		const timeline: string[] = []
		mockZone(timeline, { catchAllFails: true })
		installWrangler(timeline, { upload: successResult(`Worker Version ID: ${VERSION_ID}`) })
		const logger = createLogger()

		const result = await deploy(logger)

		expect(result.exitCode).toBe(1)
		// A 2016 is retried three times before it is reported.
		expect(timeline).toEqual([
			'POST rule forward',
			'upload',
			'PUT catch_all worker',
			'PUT catch_all worker',
			'PUT catch_all worker',
			'PUT catch_all worker'
		])
		const output = renderMessages(logger).join('\n')
		expect(output).toContain(`"demo-emailing" WAS uploaded (version ${VERSION_ID})`)
		expect(output).toContain(
			'Email catch-all (zone example.com) → Worker "demo-emailing" could not be set'
		)
		expect(output).toContain('Workers Script Info not found')
		expect(output).not.toContain('Deployed successfully')
	})

	test('--dry-run lists the worker route as after the upload, and writes nothing', async () => {
		// Mutant: dropping the after-upload step from the dry-run plan leaves the catch-all unlisted.
		const timeline: string[] = []
		mockZone(timeline)
		const executions = installWrangler(timeline, { upload: successResult() })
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
