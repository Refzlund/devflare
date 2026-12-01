import { describe, expect, mock, test } from 'bun:test'
import { CloudflareAPIError } from '../../../src/cloudflare/api'
import { prepareMaterializedConfigResourcesForDeploy } from '../../../src/config/deploy-resources'
import {
	DEVFLARE_RECORD_COMMENT,
	describeWorkerEmailRoutes,
	EmailRouteError,
	provisionWorkerEmailRoutes,
	provisionZoneResources,
	qualifyRecordName,
	type ZoneProvisionApi,
	ZoneProvisionError,
	type ZoneProvisionResult
} from '../../../src/config/deploy-zones'
import type { DevflareConfig } from '../../../src/config/schema'

/*
	Two layers, and the second matters most.

	The first is the reconciler, driven through injected mocks — what it creates, what it leaves
	alone, and what it refuses to do.

	The second is DRY-RUN and PREVIEW safety, driven through the real
	`prepareMaterializedConfigResourcesForDeploy`, because the guards that make those safe live in
	the deploy path and not in the reconciler. Testing the reconciler alone would prove nothing about
	either: both failure modes are a mutation reaching the live API because a caller did not stop it.
*/

/** A zone lookup that answers for `example.com` and treats anything under it as a subdomain. */
function zoneFor(domain: string) {
	return {
		id: 'zone_1',
		name: 'example.com',
		domain,
		isSubdomain: domain !== 'example.com'
	}
}

/** Every zone call as a mock, with read-only defaults a test can override per case. */
function makeZoneApi(overrides: Partial<ZoneProvisionApi> = {}) {
	return {
		resolveZone: mock(async (domain: string) => zoneFor(domain)),
		listDestinationAddresses: mock(async () => [
			{
				tag: 'da_1',
				email: 'someone@example.net',
				verified: '2026-01-01T00:00:00Z'
			}
		]),
		createDestinationAddress: mock(async (_accountId: string, email: string) => ({ email })),
		getEmailRoutingSettings: mock(async () => ({
			enabled: true,
			status: 'ready'
		})),
		enableEmailRouting: mock(async () => ({ enabled: true })),
		listEmailRoutingRules: mock(async () => []),
		createEmailRoutingRule: mock(async (_zoneId: string, rule) => rule),
		getEmailRoutingCatchAll: mock(async () => ({
			enabled: true,
			matchers: [{ type: 'all' as const }],
			actions: [{ type: 'drop' as const }]
		})),
		setEmailRoutingCatchAll: mock(async (_zoneId: string, rule) => rule),
		listSendingDomains: mock(async () => [{ tag: 'sd_1', name: 'example.com', enabled: true }]),
		createSendingDomain: mock(async (_zoneId: string, name: string) => ({
			tag: 'sd_new',
			name,
			enabled: true
		})),
		getSendingDomainDnsStatus: mock(async () => ({ status: 'ready' as const })),
		listDnsRecords: mock(async () => []),
		createDnsRecord: mock(async (_zoneId: string, record) => record),
		updateDnsRecord: mock(async (_zoneId: string, _recordId: string, record) => record),
		...overrides
	} satisfies ZoneProvisionApi
}

/** Run a pass and hand back the accumulator it filled, so a test reads one value. */
async function provision(
	zones: DevflareConfig['zones'],
	api: ZoneProvisionApi
): Promise<ZoneProvisionResult> {
	const result: ZoneProvisionResult = {
		created: [],
		existing: [],
		warnings: []
	}
	await provisionZoneResources(zones, 'acct_1', api, result)
	return result
}

/** Run the AFTER-UPLOAD pass — the Worker-targeted routes — and hand back what it filled. */
async function provisionAfterUpload(
	zones: DevflareConfig['zones'],
	api: ZoneProvisionApi
): Promise<ZoneProvisionResult> {
	const result: ZoneProvisionResult = {
		created: [],
		existing: [],
		warnings: []
	}
	await provisionWorkerEmailRoutes(zones, 'acct_1', api, result)
	return result
}

describe('qualifyRecordName — where a declared record actually lands', () => {
	test('a relative name resolves against the domain it was declared under', () => {
		expect(qualifyRecordName('_dmarc', 'example.com')).toBe('_dmarc.example.com')
	})

	test('`@` is the domain itself', () => {
		expect(qualifyRecordName('@', 'example.com')).toBe('example.com')
	})

	test('a name already qualified is left alone, trailing dot and case included', () => {
		expect(qualifyRecordName('_dmarc.example.com.', 'example.com')).toBe('_dmarc.example.com')
		expect(qualifyRecordName('_DMARC.Example.COM', 'example.com')).toBe('_dmarc.example.com')
	})

	test('a SUBDOMAIN resolves against itself, not its zone apex', () => {
		// The footgun this function exists for. `mail.example.com` lives in the `example.com` zone, so
		// resolving against the apex would write `_dmarc.example.com` — a real record, in the right
		// zone, protecting the wrong domain, and passing any check that only asks which zone it is in.
		expect(qualifyRecordName('_dmarc', 'mail.example.com')).toBe('_dmarc.mail.example.com')
	})

	test('a name that merely ENDS with the domain string is still relative', () => {
		// `notexample.com` is not a subdomain of `example.com`, so it must not be treated as qualified.
		expect(qualifyRecordName('notexample.com', 'example.com')).toBe('notexample.com.example.com')
	})
})

describe('Email Routing rules and the catch-all', () => {
	test('creates a declared rule that is not there, matching Cloudflare shape', async () => {
		const api = makeZoneApi()

		const result = await provisionAfterUpload(
			{
				'example.com': {
					emailRouting: {
						rules: [{ to: 'support@example.com', worker: 'api' }]
					}
				}
			},
			api
		)

		expect(api.createEmailRoutingRule).toHaveBeenCalledTimes(1)
		expect(api.createEmailRoutingRule.mock.calls[0]?.[1]).toEqual({
			name: 'devflare: support@example.com',
			enabled: true,
			priority: 1,
			matchers: [{ type: 'literal', field: 'to', value: 'support@example.com' }],
			actions: [{ type: 'worker', value: ['api'] }]
		})
		expect(result.created).toContain('Email rule support@example.com (zone example.com)')
	})

	test('a rule already present for the address is REUSED, so a second deploy is a no-op', async () => {
		const api = makeZoneApi({
			listEmailRoutingRules: mock(async () => [
				{
					tag: 'r1',
					matchers: [
						{
							type: 'literal' as const,
							field: 'to' as const,
							value: 'support@example.com'
						}
					],
					actions: [{ type: 'worker' as const, value: ['api'] }]
				}
			])
		})

		const result = await provisionAfterUpload(
			{
				'example.com': {
					emailRouting: {
						rules: [{ to: 'support@example.com', worker: 'api' }]
					}
				}
			},
			api
		)

		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
		expect(result.created).toEqual([])
		expect(result.existing).toContain('Email rule support@example.com (zone example.com)')
	})

	test('a rule whose live action DIFFERS is reported and left alone, never rewritten', async () => {
		// A rule is a live mail route. One edited by hand in the dashboard is far more likely to be a
		// deliberate operational change than a stale value, so the deploy says so instead of silently
		// redirecting real mail back.
		const api = makeZoneApi({
			listEmailRoutingRules: mock(async () => [
				{
					tag: 'r1',
					matchers: [
						{
							type: 'literal' as const,
							field: 'to' as const,
							value: 'support@example.com'
						}
					],
					actions: [{ type: 'forward' as const, value: ['someone@example.net'] }]
				}
			])
		})

		const result = await provisionAfterUpload(
			{
				'example.com': {
					emailRouting: {
						rules: [{ to: 'support@example.com', worker: 'api' }]
					}
				}
			},
			api
		)

		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
		expect(result.existing.join('\n')).toContain('its action differs from the declared one')
	})

	test('two spellings of one address in a single pass create ONE rule, not two', async () => {
		// The map has to learn what this pass created. Otherwise both declarations miss the live list
		// and both create, leaving two rules racing for the same mail — and the NEXT deploy sees one
		// entry per address and calls both fine, so the duplicate never surfaces again. (The schema
		// rejects this too; the runtime must not depend on that being the only guard.)
		const api = makeZoneApi()

		await provisionAfterUpload(
			{
				'example.com': {
					emailRouting: {
						rules: [
							{ to: 'support@example.com', worker: 'api' },
							{ to: 'SUPPORT@example.com', worker: 'api' }
						]
					}
				}
			},
			api
		)

		expect(api.createEmailRoutingRule).toHaveBeenCalledTimes(1)
	})

	test('routing OFF without `enable` fails, and the message says how to fix it', async () => {
		const api = makeZoneApi({
			getEmailRoutingSettings: mock(async () => ({
				enabled: false,
				status: 'unconfigured'
			}))
		})

		const failure = provision(
			{
				'example.com': {
					emailRouting: { rules: [{ to: 'support@example.com', drop: true }] }
				}
			},
			api
		)

		await expect(failure).rejects.toThrow(ZoneProvisionError)
		await failure.catch((error: unknown) => {
			expect((error as Error).message).toContain('emailRouting.enable = true')
			expect((error as Error).message).toContain('MX')
		})
		expect(api.enableEmailRouting).not.toHaveBeenCalled()
		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
	})

	test('routing OFF with `enable: true` is authorization, and it turns it on', async () => {
		const api = makeZoneApi({
			getEmailRoutingSettings: mock(async () => ({
				enabled: false,
				status: 'unconfigured'
			}))
		})

		const result = await provision(
			{ 'example.com': { emailRouting: { enable: true, rules: [] } } },
			api
		)

		expect(api.enableEmailRouting).toHaveBeenCalledTimes(1)
		expect(result.created).toContain('Email Routing enabled: example.com')
	})

	test('the catch-all is left alone only when it is live AND already says the same thing', async () => {
		const alreadyDropping = makeZoneApi()
		await provision(
			{ 'example.com': { emailRouting: { catchAll: { drop: true } } } },
			alreadyDropping
		)
		expect(alreadyDropping.setEmailRoutingCatchAll).not.toHaveBeenCalled()

		const forwarding = makeZoneApi()
		const result = await provision(
			{
				'example.com': {
					emailRouting: { catchAll: { forward: ['someone@example.net'] } }
				}
			},
			forwarding
		)
		expect(forwarding.setEmailRoutingCatchAll).toHaveBeenCalledTimes(1)
		expect(result.created.join('\n')).toContain('Email catch-all (zone example.com)')
	})

	test('a catch-all that matches but is DISABLED is written, not reported as correct', async () => {
		// Cloudflare's own default on a freshly enabled zone is drop-and-disabled, so this is the very
		// first deploy of `catchAll: { drop: true }`, not an exotic case. Comparing only the actions
		// would report "already correct" for a catch-all that is doing nothing at all.
		const api = makeZoneApi({
			getEmailRoutingCatchAll: mock(async () => ({
				enabled: false,
				matchers: [{ type: 'all' as const }],
				actions: [{ type: 'drop' as const }]
			}))
		})

		await provision({ 'example.com': { emailRouting: { catchAll: { drop: true } } } }, api)

		expect(api.setEmailRoutingCatchAll).toHaveBeenCalledTimes(1)
		expect(api.setEmailRoutingCatchAll.mock.calls[0]?.[1]).toMatchObject({
			enabled: true
		})
	})
})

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

describe('provisionZoneResources — forwarding destinations', () => {
	const forwards = {
		'example.com': {
			emailRouting: {
				rules: [{ to: 'press@example.com', forward: ['new@example.net'] }]
			}
		}
	}

	test('an unknown forward address is ADDED, which is what sends the verification email', async () => {
		// The whole reason this step exists. Creating the RULE does not create the ADDRESS — Cloudflare
		// accepts a rule pointing at an address it has never heard of, then silently drops every message.
		// Nobody can click a link that was never sent.
		const api = makeZoneApi()

		const result = await provision(forwards, api)

		expect(api.createDestinationAddress).toHaveBeenCalledTimes(1)
		expect(api.createDestinationAddress.mock.calls[0]?.[1]).toBe('new@example.net')
		expect(result.created.join('\n')).toContain('verification email sent')
		expect(result.warnings.join('\n')).toContain('silently drops')
	})

	test('it runs BEFORE the rule that needs it', async () => {
		const order: string[] = []
		const api = makeZoneApi({
			createDestinationAddress: mock(async (_accountId: string, email: string) => {
				order.push('address')
				return { email }
			}),
			createEmailRoutingRule: mock(async (_zoneId: string, rule) => {
				order.push('rule')
				return rule
			})
		})

		await provision(forwards, api)

		expect(order).toEqual(['address', 'rule'])
	})

	test('an address that exists but is UNVERIFIED warns rather than failing', async () => {
		// The click belongs to whoever owns that mailbox and may happen days later. Failing here would
		// make a correct configuration unshippable until somebody read their email.
		const api = makeZoneApi({
			listDestinationAddresses: mock(async () => [{ tag: 'da_1', email: 'new@example.net' }])
		})

		const result = await provision(forwards, api)

		expect(api.createDestinationAddress).not.toHaveBeenCalled()
		expect(result.warnings.join('\n')).toContain('NOT verified yet')
	})

	test('a verified address is left alone and says nothing alarming', async () => {
		const api = makeZoneApi({
			listDestinationAddresses: mock(async () => [
				{
					tag: 'da_1',
					email: 'NEW@Example.NET',
					verified: '2026-01-01T00:00:00Z'
				}
			])
		})

		const result = await provision(forwards, api)

		expect(api.createDestinationAddress).not.toHaveBeenCalled()
		expect(result.warnings).toEqual([])
		expect(result.existing).toContain('Destination address new@example.net')
	})

	test('the catch-all forward counts too, and a domain with no forward asks nothing', async () => {
		const withCatchAll = makeZoneApi()
		await provision(
			{
				'example.com': {
					emailRouting: { catchAll: { forward: ['new@example.net'] } }
				}
			},
			withCatchAll
		)
		expect(withCatchAll.createDestinationAddress).toHaveBeenCalledTimes(1)

		// A worker/drop-only domain must not pay for the lookup at all.
		const noForward = makeZoneApi()
		await provision(
			{
				'example.com': {
					emailRouting: { rules: [{ to: 'a@example.com', drop: true }] }
				}
			},
			noForward
		)
		expect(noForward.listDestinationAddresses).not.toHaveBeenCalled()
	})
})

describe('provisionZoneResources — Email Sending', () => {
	test('a domain already onboarded and enabled is reported, and nothing is written', async () => {
		const api = makeZoneApi()

		const result = await provision({ 'example.com': { emailSending: {} } }, api)

		expect(api.createSendingDomain).not.toHaveBeenCalled()
		expect(result.existing).toContain('Email Sending: example.com')
	})

	test('a domain that is NOT onboarded fails, naming both ways to fix it', async () => {
		// Onboarding makes Cloudflare write AND LOCK records in the zone, so it is a real mutation and
		// not a registration formality — same stance as enabling Email Routing.
		const api = makeZoneApi({ listSendingDomains: mock(async () => []) })

		const failure = provision({ 'example.com': { emailSending: {} } }, api)

		await expect(failure).rejects.toThrow(ZoneProvisionError)
		await failure.catch((error: unknown) => {
			expect((error as Error).message).toContain('emailSending.enable = true')
			expect((error as Error).message).toContain('wrangler email sending enable example.com')
		})
		expect(api.createSendingDomain).not.toHaveBeenCalled()
	})

	test('an onboarded but DISABLED domain also fails, and says which of the two it is', async () => {
		// Present in the list is not the same as able to send. Reporting it as fine because a row exists
		// would leave every message failing with a config that looks provisioned.
		const api = makeZoneApi({
			listSendingDomains: mock(async () => [{ tag: 'sd_1', name: 'example.com', enabled: false }])
		})

		const failure = provision({ 'example.com': { emailSending: {} } }, api)

		await failure.catch((error: unknown) => {
			expect((error as Error).message).toContain('onboarded but switched OFF')
		})
	})

	test('`enable: true` onboards it', async () => {
		const api = makeZoneApi({ listSendingDomains: mock(async () => []) })

		const result = await provision({ 'example.com': { emailSending: { enable: true } } }, api)

		expect(api.createSendingDomain).toHaveBeenCalledTimes(1)
		expect(api.createSendingDomain.mock.calls[0]?.[1]).toBe('example.com')
		expect(result.created).toContain('Email Sending onboarded: example.com')
	})

	test('DNS that has not propagated is a WARNING, not a failure', async () => {
		// Cloudflare writes the records at onboarding but they take minutes. Failing here would fail a
		// deploy that did everything right; saying nothing would leave a sender whose DKIM never landed
		// looking provisioned while every message fails authentication.
		const api = makeZoneApi({
			getSendingDomainDnsStatus: mock(async () => ({
				status: 'misconfigured' as const,
				errors: [{ code: 'dkim.missing' }, { code: 'spf.multiple' }]
			}))
		})

		const result = await provision({ 'example.com': { emailSending: {} } }, api)

		expect(result.warnings).toHaveLength(1)
		expect(result.warnings[0]).toContain('dkim.missing, spf.multiple')
		expect(result.warnings[0]).toContain('misconfigured')
	})

	test('`unlocked` passes — the records exist and are correct', async () => {
		// Only that one has had its managed lock cleared. Warning here would cry wolf on a working setup.
		const api = makeZoneApi({
			getSendingDomainDnsStatus: mock(async () => ({
				status: 'unlocked' as const
			}))
		})

		const result = await provision({ 'example.com': { emailSending: {} } }, api)

		expect(result.warnings).toEqual([])
	})

	test('the domain is matched case-insensitively', async () => {
		const api = makeZoneApi({
			listSendingDomains: mock(async () => [{ tag: 'sd_1', name: 'EXAMPLE.COM', enabled: true }])
		})

		const result = await provision({ 'example.com': { emailSending: {} } }, api)

		expect(api.createSendingDomain).not.toHaveBeenCalled()
		expect(result.existing).toContain('Email Sending: example.com')
	})
})

describe('provisionZoneResources — DNS', () => {
	const dmarc = {
		'example.com': {
			dns: [{ type: 'TXT', name: '_dmarc', content: 'v=DMARC1; p=none' }]
		}
	}

	test('creates a missing record, qualified and with a Devflare marker', async () => {
		const api = makeZoneApi()

		const result = await provision(dmarc, api)

		expect(api.createDnsRecord.mock.calls[0]?.[1]).toEqual({
			type: 'TXT',
			name: '_dmarc.example.com',
			content: 'v=DMARC1; p=none',
			ttl: 1,
			comment: DEVFLARE_RECORD_COMMENT
		})
		expect(result.created).toContain('DNS TXT _dmarc.example.com (zone example.com)')
	})

	test('leaves an identical record alone', async () => {
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_1',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=none',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT
				}
			])
		})

		const result = await provision(dmarc, api)

		expect(api.createDnsRecord).not.toHaveBeenCalled()
		expect(api.updateDnsRecord).not.toHaveBeenCalled()
		expect(result.existing).toContain('DNS TXT _dmarc.example.com (zone example.com)')
	})

	test('rewrites a record whose content drifted, and names the old value', async () => {
		// Declaring a record means owning it — which is what turns a staged DMARC rollout into a config
		// edit. The previous value goes in the label so an overwrite nobody expected is readable after.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_1',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=quarantine',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT
				}
			])
		})

		const result = await provision(dmarc, api)

		expect(api.updateDnsRecord).toHaveBeenCalledTimes(1)
		expect(api.updateDnsRecord.mock.calls[0]?.[1]).toBe('rec_1')
		expect(result.created.join('\n')).toContain('updated from "v=DMARC1; p=quarantine"')
	})

	test('a record CLOUDFLARE owns is reported, not written — and the write is never attempted', async () => {
		// The collision that actually happens: onboarding a sending domain writes and locks a DMARC policy
		// at `_dmarc.<domain>` — the apex, not the `cf-bounce` subdomain the rest of the managed set uses,
		// so it lands on exactly the name a config wants for its own `rua=`. A write to it answers HTTP 400
		// code 1046, which reaches the operator as a bare Cloudflare error naming neither the record nor the
		// remedy. Warned rather than thrown: nothing is destroyed, and a reporting record must not block
		// shipping the worker the deploy is about.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_locked',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=reject;',
					ttl: 1,
					meta: { read_only: true, email_routing: true }
				}
			])
		})

		const result = await provision(dmarc, api)

		expect(api.updateDnsRecord).not.toHaveBeenCalled()
		expect(api.createDnsRecord).not.toHaveBeenCalled()

		const warning = result.warnings.join('\n')
		expect(warning).toContain('_dmarc.example.com')
		expect(warning).toContain('v=DMARC1; p=reject;')
		expect(warning).toContain('v=DMARC1; p=none')
		expect(warning).toContain('rua=')
	})

	test('a managed record whose content ALREADY matches is ordinary, not a warning', async () => {
		// The guard must fire on divergence, not on the lock. A locked record that already says what the
		// config says is a converged deploy — warning there would cry wolf on every run of a working setup,
		// which is how a warning stops being read at all.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_locked',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=none',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT,
					meta: { read_only: true }
				}
			])
		})

		const result = await provision(dmarc, api)

		expect(result.warnings).toEqual([])
		expect(result.existing).toContain('DNS TXT _dmarc.example.com (zone example.com)')
	})

	test('a record with NO meta is treated as ordinary and still rewritten', async () => {
		// `meta` is opaque in Cloudflare's published schema and these keys are observed rather than
		// documented, so the guard reads them defensively. Absent meta must mean "ordinary record" — the
		// alternative, treating unknown as managed, would silently stop reconciling every normal record.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_1',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=quarantine',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT,
					meta: {}
				}
			])
		})

		const result = await provision(dmarc, api)

		expect(api.updateDnsRecord).toHaveBeenCalledTimes(1)
		expect(result.warnings).toEqual([])
	})

	test('a drifted TTL or MX PRIORITY is reconciled too, not silently reported as correct', async () => {
		// MX priority is a live mail-delivery decision, and the documented contract is that a declared
		// record does not stay at a value the config disagrees with. Comparing only `content` would
		// leave a wrong priority in place forever while reporting convergence.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_mx',
					type: 'MX',
					name: 'example.com',
					content: 'route1.mx.cloudflare.net',
					ttl: 300,
					priority: 99,
					comment: DEVFLARE_RECORD_COMMENT
				}
			])
		})

		await provision(
			{
				'example.com': {
					dns: [
						{
							type: 'MX',
							name: '@',
							content: 'route1.mx.cloudflare.net',
							ttl: 3600,
							priority: 10
						}
					]
				}
			},
			api
		)

		expect(api.updateDnsRecord).toHaveBeenCalledTimes(1)
		expect(api.updateDnsRecord.mock.calls[0]?.[2]).toMatchObject({
			ttl: 3600,
			priority: 10
		})
	})

	test('an AMBIGUOUS record set is refused rather than guessed at', async () => {
		// A type and name pair is an RRSET, not a unique key: an apex TXT routinely holds an SPF record
		// AND a vendor verification string. Rewriting whichever Cloudflare returned first would destroy
		// the verification record and leave the domain with two SPF records — a permanent error for the
		// whole domain under RFC 7208, from nothing worse than declaring your own SPF.
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_google',
					type: 'TXT',
					name: 'example.com',
					content: 'google-site-verification=AbCdEf'
				},
				{
					id: 'rec_other',
					type: 'TXT',
					name: 'example.com',
					content: 'something-else'
				}
			])
		})

		const failure = provision(
			{
				'example.com': {
					dns: [{ type: 'TXT', name: '@', content: 'v=spf1 -all' }]
				}
			},
			api
		)

		await expect(failure).rejects.toThrow(ZoneProvisionError)
		await failure.catch((error: unknown) => {
			expect((error as Error).message).toContain('2 records already exist')
		})
		expect(api.updateDnsRecord).not.toHaveBeenCalled()
		expect(api.createDnsRecord).not.toHaveBeenCalled()
	})

	test('in an ambiguous set, the record Devflare itself wrote is the one it updates', async () => {
		const api = makeZoneApi({
			listDnsRecords: mock(async () => [
				{
					id: 'rec_google',
					type: 'TXT',
					name: 'example.com',
					content: 'google-site-verification=AbCdEf'
				},
				{
					id: 'rec_own',
					type: 'TXT',
					name: 'example.com',
					content: 'v=spf1 ~all',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT
				}
			])
		})

		await provision(
			{
				'example.com': {
					dns: [{ type: 'TXT', name: '@', content: 'v=spf1 -all' }]
				}
			},
			api
		)

		expect(api.updateDnsRecord).toHaveBeenCalledTimes(1)
		expect(api.updateDnsRecord.mock.calls[0]?.[1]).toBe('rec_own')
	})
})

describe('provisionZoneResources — shape of the pass itself', () => {
	test('an absent `zones` namespace makes no Cloudflare call at all', async () => {
		const api = makeZoneApi()

		const result = await provision(undefined, api)

		expect(api.resolveZone).not.toHaveBeenCalled()
		expect(result).toEqual({ created: [], existing: [], warnings: [] })
	})

	test('a domain declaring neither routing nor DNS is skipped before the zone lookup', async () => {
		// The lookup costs a request per domain label, so an empty entry must not pay for one.
		const api = makeZoneApi()

		await provision({ 'example.com': {} }, api)

		expect(api.resolveZone).not.toHaveBeenCalled()
	})

	test('partial progress SURVIVES a throw, so the orphan report can name it', async () => {
		// The whole reason the accumulator is passed in. Enabling Email Routing rewrites a domain's MX
		// records; if the next call then fails and the progress is lost with the return value, the
		// operator is told only what Cloudflare said and never learns their mail was just redirected.
		const api = makeZoneApi({
			getEmailRoutingSettings: mock(async () => ({
				enabled: false,
				status: 'unconfigured'
			})),
			createEmailRoutingRule: mock(async () => {
				throw new Error('Cloudflare 400: destination not verified')
			})
		})

		const result: ZoneProvisionResult = { created: [], existing: [] }
		const failure = provisionZoneResources(
			{
				'example.com': {
					emailRouting: {
						enable: true,
						rules: [{ to: 'support@example.com', drop: true }]
					}
				}
			},
			'acct_1',
			api,
			result
		)

		await expect(failure).rejects.toThrow('destination not verified')
		expect(result.created).toContain('Email Routing enabled: example.com')
	})
})

describe('the deploy path guards zone provisioning', () => {
	const config: DevflareConfig = {
		name: 'zone-worker',
		compatibilityDate: '2026-05-01',
		compatibilityFlags: [],
		zones: {
			'example.com': {
				emailSending: { enable: true },
				emailRouting: {
					enable: true,
					rules: [{ to: 'support@example.com', worker: 'api' }],
					catchAll: { forward: ['someone@example.net'] }
				},
				dns: [{ type: 'TXT', name: '_dmarc', content: 'v=DMARC1; p=reject' }]
			}
		}
	}

	/** Everything in the WORST state, so any missing guard shows up as a recorded mutation. */
	function worstCaseApi() {
		return makeZoneApi({
			listSendingDomains: mock(async () => []),
			listDestinationAddresses: mock(async () => []),
			getEmailRoutingSettings: mock(async () => ({
				enabled: false,
				status: 'unconfigured'
			})),
			getEmailRoutingCatchAll: mock(async () => ({
				enabled: false,
				matchers: [{ type: 'all' as const }],
				actions: [{ type: 'drop' as const }]
			})),
			listDnsRecords: mock(async () => [
				{
					id: 'rec_1',
					type: 'TXT',
					name: '_dmarc.example.com',
					content: 'v=DMARC1; p=none',
					ttl: 1,
					comment: DEVFLARE_RECORD_COMMENT
				}
			])
		})
	}

	/** Assert not one of the six mutations happened. */
	function expectNoMutation(api: ReturnType<typeof makeZoneApi>) {
		expect(api.enableEmailRouting).not.toHaveBeenCalled()
		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
		expect(api.setEmailRoutingCatchAll).not.toHaveBeenCalled()
		expect(api.createDnsRecord).not.toHaveBeenCalled()
		expect(api.updateDnsRecord).not.toHaveBeenCalled()
		expect(api.createSendingDomain).not.toHaveBeenCalled()
		expect(api.createDestinationAddress).not.toHaveBeenCalled()
	}

	test('describeOnly performs no zone mutation, while still reading the real state', async () => {
		// The single highest-risk thing in zone provisioning. Account resources are only ever CREATED,
		// so the dry-run guard used to stub `create*` and that was enough. A zone is also enabled, its
		// catch-all replaced and its records rewritten — three mutations that are not creations. Left
		// unstubbed they would run for real while the command printed a plan and claimed to be a
		// preview, and enabling Email Routing rewrites the MX records for an entire domain.
		const api = worstCaseApi()

		const result = await prepareMaterializedConfigResourcesForDeploy(config, {
			accountId: 'acct_1',
			describeOnly: true,
			cloudflare: api
		})

		expectNoMutation(api)

		// The positive control. Without it this test would also pass if zone provisioning never ran —
		// which is the failure that reads exactly like success.
		expect(api.resolveZone).toHaveBeenCalledTimes(1)
		expect(api.getEmailRoutingSettings).toHaveBeenCalledTimes(1)
		expect(api.listDnsRecords).toHaveBeenCalledTimes(1)
		expect(result.created.zones.length).toBeGreaterThan(0)
	})

	test('describeOnly hands back an after-upload step that PLANS the worker routes and writes nothing', async () => {
		// `--dry-run` runs this step to list what a real deploy would set after the upload. It is bound
		// to the stubbed API, so the worker rule shows up as a would-create while no write leaves.
		// Mutant: binding the step to a fresh, unstubbed API instead of the stubbed object makes
		// `createEmailRoutingRule` fire here.
		const api = worstCaseApi()

		const prepared = await prepareMaterializedConfigResourcesForDeploy(config, {
			accountId: 'acct_1',
			describeOnly: true,
			cloudflare: api
		})
		const afterUpload: ZoneProvisionResult = { created: [], existing: [], warnings: [] }
		await prepared.afterUpload?.provision(afterUpload)

		expectNoMutation(api)
		expect(api.listEmailRoutingRules).toHaveBeenCalledTimes(1)
		expect(afterUpload.created).toEqual(['Email rule support@example.com (zone example.com)'])
	})

	test('a PREVIEW deploy provisions no zone resources, and does not even look', async () => {
		// A rule or a record belongs to the whole domain and has no branch-scoped form, so a preview
		// that provisioned them would redirect production mail from a feature branch and leave the
		// change behind when the branch was deleted. Unlike dry-run this skips the READS too — there is
		// nothing to plan, because nothing will happen.
		const api = worstCaseApi()

		const result = await prepareMaterializedConfigResourcesForDeploy(config, {
			accountId: 'acct_1',
			environment: 'preview',
			cloudflare: api
		})

		expectNoMutation(api)
		expect(api.resolveZone).not.toHaveBeenCalled()
		expect(result.created.zones).toEqual([])
		// Nor anything left for after the upload.
		expect(result.afterUpload).toBeUndefined()
	})

	test('a real deploy DOES perform them, so both guards above are measuring something', async () => {
		// The control for both. Same config, same mocks, neither guard engaged.
		const api = worstCaseApi()

		const prepared = await prepareMaterializedConfigResourcesForDeploy(config, {
			accountId: 'acct_1',
			cloudflare: api
		})

		// The declared rule routes to a Worker, so preparation leaves it for after the upload…
		expect(api.createEmailRoutingRule).not.toHaveBeenCalled()
		await prepared.afterUpload?.provision({ created: [], existing: [], warnings: [] })

		// …and the step it hands back writes it.
		expect(api.enableEmailRouting).toHaveBeenCalledTimes(1)
		expect(api.createEmailRoutingRule).toHaveBeenCalledTimes(1)
		expect(api.setEmailRoutingCatchAll).toHaveBeenCalledTimes(1)
		expect(api.updateDnsRecord).toHaveBeenCalledTimes(1)
		expect(api.createSendingDomain).toHaveBeenCalledTimes(1)
		expect(api.createDestinationAddress).toHaveBeenCalledTimes(1)
	})

	test('a non-preview NAMED environment still provisions', async () => {
		// `preview` is the only environment with the no-zone rule; a `staging` deploy is a real deploy.
		const api = worstCaseApi()

		await prepareMaterializedConfigResourcesForDeploy(config, {
			accountId: 'acct_1',
			environment: 'staging',
			cloudflare: api
		})

		expect(api.resolveZone).toHaveBeenCalledTimes(1)
		expect(api.enableEmailRouting).toHaveBeenCalledTimes(1)
	})
})
