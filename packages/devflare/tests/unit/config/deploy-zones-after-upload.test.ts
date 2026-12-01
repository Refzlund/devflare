import { describe, expect, mock, test } from 'bun:test'
import { CloudflareAPIError } from '../../../src/cloudflare/api'
import {
	describeWorkerEmailRoutes,
	EmailRouteError,
	provisionWorkerEmailRoutes,
	type ZoneProvisionResult
} from '../../../src/config/deploy-zones'
import type { DevflareConfig } from '../../../src/config/schema'
import { makeZoneApi, provision, provisionAfterUpload } from '../../helpers/zone-provision-api'

/*
	Worker-targeted Email Routing — the routes devflare sets AFTER the upload, because Cloudflare
	refuses a route to a Worker that does not exist yet (error 2016). Split from `deploy-zones.test.ts`,
	which covers the preparation pass, to keep both files under the source-size ceiling; the mock API
	and the two pass runners they share live in `tests/helpers/zone-provision-api.ts`.
*/

describe('Email Routing to a Worker waits for the upload', () => {
	/*
		Cloudflare refuses a route naming a Worker that does not exist yet (`2016: Workers Script Info
		not found`), so an app routing mail to ITS OWN worker could never pass its first deploy while
		those routes were written in preparation. Preparation now skips every `worker` route and
		`provisionWorkerEmailRoutes` writes them after the upload.
	*/
	const selfRouting: DevflareConfig['zones'] = {
		'example.com': {
			emailRouting: {
				rules: [
					{ to: 'press@example.com', forward: ['someone@example.net'] },
					{ to: 'inbox@example.com', worker: 'emailing' }
				],
				catchAll: { worker: 'emailing' }
			}
		}
	}

	test('preparation sets NO worker route — not the rule, not the catch-all', async () => {
		// Mutant: dropping the `!isWorkerTargeted` filter on the catch-all or the rules in
		// `provisionEmailRouting` puts the write back before the upload, which is the defect.
		const api = makeZoneApi()

		const result = await provision(selfRouting, api)

		expect(api.setEmailRoutingCatchAll).not.toHaveBeenCalled()
		const ruleActions = api.createEmailRoutingRule.mock.calls.map(
			(call) => call[1].actions[0]?.type
		)
		expect(ruleActions).not.toContain('worker')
		expect(result.created.join('\n')).not.toContain('inbox@example.com')
		expect(result.created.join('\n')).not.toContain('catch-all')
	})

	test('preparation still creates the FORWARD rule, and its destination first', async () => {
		// Only `worker` actions moved. Mutant: filtering every rule out of preparation (or skipping
		// `provisionRoutingRules` there) leaves forwarding rules unwritten.
		const order: string[] = []
		const api = makeZoneApi({
			listDestinationAddresses: mock(async () => []),
			createDestinationAddress: mock(async (_accountId: string, email: string) => {
				order.push('address')
				return { email }
			}),
			createEmailRoutingRule: mock(async (_zoneId: string, rule) => {
				order.push(`rule:${rule.actions[0]?.type}`)
				return rule
			})
		})

		const result = await provision(selfRouting, api)

		expect(order).toEqual(['address', 'rule:forward'])
		expect(result.created).toContain('Email rule press@example.com (zone example.com)')
	})

	test('the after-upload pass sets the worker rule and the worker catch-all, and only those', async () => {
		const api = makeZoneApi()

		const result = await provisionAfterUpload(selfRouting, api)

		expect(api.createEmailRoutingRule).toHaveBeenCalledTimes(1)
		expect(api.createEmailRoutingRule.mock.calls[0]?.[1].actions).toEqual([
			{ type: 'worker', value: ['emailing'] }
		])
		expect(api.setEmailRoutingCatchAll).toHaveBeenCalledTimes(1)
		expect(api.setEmailRoutingCatchAll.mock.calls[0]?.[1]).toMatchObject({
			enabled: true,
			actions: [{ type: 'worker', value: ['emailing'] }]
		})
		// It touches nothing preparation owns: no routing switch, no destination, no DNS.
		expect(api.getEmailRoutingSettings).not.toHaveBeenCalled()
		expect(api.listDestinationAddresses).not.toHaveBeenCalled()
		expect(result.created).toEqual([
			'Email rule inbox@example.com (zone example.com)',
			'Email catch-all (zone example.com) — set to worker'
		])
	})

	test('a worker rule keeps the priority its place in the WHOLE list gives it', async () => {
		// Mutant: numbering by index within the after-upload subset gives `inbox@` priority 1, the
		// same as `press@`, so the split silently reorders the zone's rules.
		const api = makeZoneApi()

		await provisionAfterUpload(selfRouting, api)

		expect(api.createEmailRoutingRule.mock.calls[0]?.[1].priority).toBe(2)
	})

	test('a second deploy is a no-op that reports every worker route as existing', async () => {
		const api = makeZoneApi({
			listEmailRoutingRules: mock(async () => [
				{
					tag: 'r2',
					matchers: [
						{
							type: 'literal' as const,
							field: 'to' as const,
							value: 'inbox@example.com'
						}
					],
					actions: [{ type: 'worker' as const, value: ['emailing'] }]
				}
			]),
			getEmailRoutingCatchAll: mock(async () => ({
				enabled: true,
				matchers: [{ type: 'all' as const }],
				actions: [{ type: 'worker' as const, value: ['emailing'] }]
			}))
		})

		const result = await provisionAfterUpload(selfRouting, api)

		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
		expect(api.setEmailRoutingCatchAll).not.toHaveBeenCalled()
		expect(result.created).toEqual([])
		expect(result.existing).toEqual([
			'Email rule inbox@example.com (zone example.com)',
			'Email catch-all (zone example.com)'
		])
	})

	test('a domain with no worker route costs the after-upload pass no request at all', async () => {
		const api = makeZoneApi()

		await provisionAfterUpload(
			{
				'example.com': {
					emailRouting: {
						rules: [{ to: 'a@example.com', drop: true }],
						catchAll: { drop: true }
					},
					dns: [{ type: 'TXT', name: '_dmarc', content: 'v=DMARC1; p=none' }]
				}
			},
			api
		)

		expect(api.resolveZone).not.toHaveBeenCalled()
	})

	test("a failed write names the route, keeping Cloudflare's own error as the cause", async () => {
		const cloudflare = new Error(
			'Cloudflare PUT /zones/zone_1/email/routing/rules/catch_all failed (2016): Workers Script Info not found'
		)
		const api = makeZoneApi({
			setEmailRoutingCatchAll: mock(async () => {
				throw cloudflare
			})
		})
		const result: ZoneProvisionResult = { created: [], existing: [], warnings: [] }

		const failure = provisionWorkerEmailRoutes(selfRouting, 'acct_1', api, result)

		await expect(failure).rejects.toBeInstanceOf(EmailRouteError)
		await failure.catch((error: EmailRouteError) => {
			expect(error.route).toBe('Email catch-all (zone example.com)')
			expect(error.operation).toBe('write')
			expect(error.worker).toBe('emailing')
			expect(error.cause).toBe(cloudflare)
			expect(error.message).toContain('Workers Script Info not found')
		})
		// The rule before it was set, and the accumulator still says so after the throw.
		expect(result.created).toEqual(['Email rule inbox@example.com (zone example.com)'])
	})

	test('a failed READ is reported as a read, so nobody is told a live route was lost', async () => {
		// Mutant: tagging the catch-all lookup as a `write` makes the deploy say the route is unset
		// when an earlier deploy's route is still in place.
		const api = makeZoneApi({
			getEmailRoutingCatchAll: mock(async () => {
				throw new Error('Cloudflare GET failed: 503')
			})
		})

		const failure = provisionAfterUpload(selfRouting, api)

		await expect(failure).rejects.toBeInstanceOf(EmailRouteError)
		await failure.catch((error: EmailRouteError) => {
			expect(error.operation).toBe('read')
			expect(error.route).toBe('Email catch-all (zone example.com)')
		})
		expect(api.setEmailRoutingCatchAll).not.toHaveBeenCalled()
	})

	test('every worker route is named up front, without a Cloudflare call', () => {
		// What an early exit lists as NOT set. Mutant: dropping the catch-all from the list leaves a
		// failed upload silent about it.
		expect(describeWorkerEmailRoutes(selfRouting)).toEqual([
			'Email rule inbox@example.com → Worker emailing',
			'Email catch-all for example.com → Worker emailing'
		])
		expect(
			describeWorkerEmailRoutes({
				'example.com': { emailRouting: { rules: [{ to: 'a@example.com', drop: true }] } }
			})
		).toEqual([])
	})
})

describe('Email Routing may not see a just-uploaded Worker at once', () => {
	const catchAllOnly: DevflareConfig['zones'] = {
		'example.com': { emailRouting: { catchAll: { worker: 'emailing' } } }
	}

	/** The error Cloudflare's client raises for a route naming a Worker it cannot find. */
	function scriptNotFound(): CloudflareAPIError {
		return new CloudflareAPIError(
			'Cloudflare PUT /zones/zone_1/email/routing/rules/catch_all failed (2016): Workers Script Info not found',
			404,
			[{ code: 2016, message: 'Workers Script Info not found' }]
		)
	}

	test('a 2016 is retried, a few seconds apart, until the write lands', async () => {
		// Mutant: removing `withWorkerRouteRetry` from the pass fails on the first 2016.
		let attempts = 0
		const api = makeZoneApi({
			setEmailRoutingCatchAll: mock(async (_zoneId: string, rule) => {
				attempts += 1
				if (attempts < 3) throw scriptNotFound()
				return rule
			})
		})
		const waits: number[] = []
		const result: ZoneProvisionResult = { created: [], existing: [], warnings: [] }

		await provisionWorkerEmailRoutes(catchAllOnly, 'acct_1', api, result, {
			sleep: async (ms) => {
				waits.push(ms)
			}
		})

		expect(attempts).toBe(3)
		expect(waits).toEqual([3000, 3000])
		expect(result.created).toEqual(['Email catch-all (zone example.com) — set to worker'])
	})

	test('it gives up after three retries and reports the 2016', async () => {
		const api = makeZoneApi({
			setEmailRoutingCatchAll: mock(async () => {
				throw scriptNotFound()
			})
		})
		const sleep = mock(async (_ms: number) => {})

		const failure = provisionWorkerEmailRoutes(
			catchAllOnly,
			'acct_1',
			api,
			{ created: [], existing: [], warnings: [] },
			{ sleep, delayMs: 5 }
		)

		await expect(failure).rejects.toThrow('Workers Script Info not found')
		expect(api.setEmailRoutingCatchAll).toHaveBeenCalledTimes(4)
		expect(sleep.mock.calls.map((call) => call[0])).toEqual([5, 5, 5])
	})

	test('any other Cloudflare error fails at once, with no retry', async () => {
		// Mutant: retrying every CloudflareAPIError turns a real failure into a delayed one.
		const api = makeZoneApi({
			createEmailRoutingRule: mock(async () => {
				throw new CloudflareAPIError('Cloudflare POST failed (10000): Authentication error', 403, [
					{ code: 10000, message: 'Authentication error' }
				])
			})
		})
		const sleep = mock(async (_ms: number) => {})

		const failure = provisionWorkerEmailRoutes(
			{ 'example.com': { emailRouting: { rules: [{ to: 'a@example.com', worker: 'emailing' }] } } },
			'acct_1',
			api,
			{ created: [], existing: [], warnings: [] },
			{ sleep }
		)

		await expect(failure).rejects.toThrow('Authentication error')
		expect(api.createEmailRoutingRule).toHaveBeenCalledTimes(1)
		expect(sleep).not.toHaveBeenCalled()
	})
})
