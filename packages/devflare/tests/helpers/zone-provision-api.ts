import { mock } from 'bun:test'
import {
	provisionWorkerEmailRoutes,
	provisionZoneResources,
	type ZoneProvisionApi,
	type ZoneProvisionResult
} from '../../src/config/deploy-zones'
import type { DevflareConfig } from '../../src/config/schema'

/*
	The mock Cloudflare zone API and the two pass runners shared by the zone-provisioning tests
	(`deploy-zones.test.ts` for the preparation pass, `deploy-zones-after-upload.test.ts` for the
	Worker-targeted routes set after the upload).
*/

/** A zone lookup that answers for `example.com` and treats anything under it as a subdomain. */
export function zoneFor(domain: string) {
	return {
		id: 'zone_1',
		name: 'example.com',
		domain,
		isSubdomain: domain !== 'example.com'
	}
}

/** Every zone call as a mock, with read-only defaults a test can override per case. */
export function makeZoneApi(overrides: Partial<ZoneProvisionApi> = {}) {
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
export async function provision(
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
export async function provisionAfterUpload(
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
