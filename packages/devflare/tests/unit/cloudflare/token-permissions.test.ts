import { describe, expect, test } from 'bun:test'
import {
	assertPlacementsNamed,
	buildIpCondition,
	buildScopedTokenPolicies,
	compareCreatedToken,
	describeTokenResources,
	formatTokenInstant,
	looksLikeSecret,
	normalizeIpRange,
	parseTokenExpiry,
	permissionFlagName,
	quoteForMessage,
	resolvePermissionFlags,
	splitListOption
} from '../../../src/cloudflare/token-permissions'
import type { AccountTokenPermissionGroup } from '../../../src/cloudflare/types'

const ACCOUNT = 'com.cloudflare.api.account'
const ZONE = 'com.cloudflare.api.account.zone'
const WORKER = 'com.cloudflare.edge.worker.script'
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef'

/** A permission-group catalogue shaped like Cloudflare's, using the API's real names. */
const CATALOG: AccountTokenPermissionGroup[] = [
	{ id: 'g-acct-settings-read', name: 'Account Settings Read', scopes: [ACCOUNT] },
	{ id: 'g-d1-read', name: 'D1 Read', scopes: [ACCOUNT] },
	{ id: 'g-d1-write', name: 'D1 Write', scopes: [ACCOUNT] },
	{ id: 'g-r2-read', name: 'Workers R2 Storage Read', scopes: [ACCOUNT] },
	{ id: 'g-r2-write', name: 'Workers R2 Storage Write', scopes: [ACCOUNT] },
	{ id: 'g-queues-write', name: 'Queues Write', scopes: [ACCOUNT] },
	{ id: 'g-workers-admin', name: 'Workers Admin', scopes: [ACCOUNT] },
	{ id: 'g-routes-write', name: 'Workers Routes Write', scopes: [ZONE] },
	{ id: 'g-dns-read', name: 'DNS Read', scopes: [ZONE] },
	{ id: 'g-zone-dns-edit', name: 'Zone DNS Edit', scopes: [ZONE] },
	{ id: 'g-zone-dns-write', name: 'Zone DNS Write', scopes: [ZONE] },
	{ id: 'g-zone-settings-read', name: 'Zone Settings Read', scopes: [ACCOUNT, ZONE] },
	{ id: 'g-analytics-read-account', name: 'Analytics Read', scopes: [ACCOUNT] },
	{ id: 'g-analytics-read-zone', name: 'Analytics Read', scopes: [ZONE] },
	{ id: 'g-worker-editor', name: 'Individual Workers Editor', scopes: [WORKER] },
	{ id: 'g-tokens-write', name: 'Account API Tokens Write', scopes: [ACCOUNT] },
	{ id: 'g-memberships', name: 'Memberships Read', scopes: ['com.cloudflare.api.user'] },
	{
		id: 'g-bucket-item-read',
		name: 'Workers R2 Storage Bucket Item Read',
		scopes: ['com.cloudflare.edge.r2.bucket']
	},
	{ id: 'g-billing-write', name: 'Billing Write', scopes: [ACCOUNT], is_selectable: false }
]

function resolveOrThrow(flags: string[]) {
	const resolution = resolvePermissionFlags(flags, CATALOG)
	expect(resolution.rejected).toEqual([])
	return resolution.resolved
}

describe('permissionFlagName', () => {
	test('derives the flag from the Cloudflare name, and normalises what is typed the same way', () => {
		expect(permissionFlagName('Workers R2 Storage Write')).toBe('WORKERS_R2_STORAGE_WRITE')
		expect(permissionFlagName('Workers Metadata Read-Only')).toBe('WORKERS_METADATA_READ_ONLY')
		expect(permissionFlagName('SSL and Certificates Read')).toBe('SSL_AND_CERTIFICATES_READ')
		expect(permissionFlagName('  d1-read ')).toBe('D1_READ')
		expect(permissionFlagName('---')).toBe('')
	})
})

describe('splitListOption', () => {
	test('splits on commas, trims, and drops empty items', () => {
		expect(splitListOption('D1_READ, D1_WRITE,,  QUEUES_WRITE ')).toEqual([
			'D1_READ',
			'D1_WRITE',
			'QUEUES_WRITE'
		])
	})
})

describe('resolvePermissionFlags', () => {
	test('matches a flag to its group in any spelling, and a display name too', () => {
		const resolved = resolveOrThrow(['d1_read', 'Workers R2 Storage Read', 'ACCOUNT-SETTINGS-READ'])
		expect(resolved.map((flag) => flag.groups.map((group) => group.id))).toEqual([
			['g-d1-read'],
			['g-r2-read'],
			['g-acct-settings-read']
		])
	})

	test("falls back from the dashboard's _EDIT to the API's _WRITE, and says so", () => {
		const [resolved] = resolveOrThrow(['D1_EDIT'])
		expect(resolved.flag).toBe('D1_WRITE')
		expect(resolved.aliasOf).toBe('D1_EDIT')
		expect(resolved.groups.map((group) => group.id)).toEqual(['g-d1-write'])
	})

	test('takes a literal match over its Edit/Write counterpart when both exist', () => {
		const [edit, write] = resolveOrThrow(['ZONE_DNS_EDIT', 'ZONE_DNS_WRITE'])
		expect([edit.flag, edit.aliasOf, edit.groups.map((group) => group.id)]).toEqual([
			'ZONE_DNS_EDIT',
			undefined,
			['g-zone-dns-edit']
		])
		expect(write.groups.map((group) => group.id)).toEqual(['g-zone-dns-write'])
	})

	test('keeps every group sharing a name, one per scope', () => {
		const [resolved] = resolveOrThrow(['ANALYTICS_READ'])
		expect(resolved.groups.map((group) => group.id)).toEqual([
			'g-analytics-read-account',
			'g-analytics-read-zone'
		])
	})

	test('resolves a flag requested twice once', () => {
		expect(resolveOrThrow(['D1_READ', 'd1 read']).length).toBe(1)
	})

	test('rejects an unknown flag with similar flags as suggestions', () => {
		const { resolved, rejected } = resolvePermissionFlags(['D1_EDTI'], CATALOG)
		expect(resolved).toEqual([])
		expect(rejected).toEqual([
			{
				requested: 'D1_EDTI',
				reason: 'matches no permission group on this account.',
				suggestions: ['D1_READ', 'D1_WRITE']
			}
		])
	})

	test('rejects token management, user-only and bucket-only groups, and unselectable ones', () => {
		const { resolved, rejected } = resolvePermissionFlags(
			[
				'ACCOUNT_API_TOKENS_WRITE',
				'MEMBERSHIPS_READ',
				'WORKERS_R2_STORAGE_BUCKET_ITEM_READ',
				'BILLING_WRITE'
			],
			CATALOG
		)
		expect(resolved).toEqual([])
		expect(rejected.map((rejection) => [rejection.requested, rejection.reason])).toEqual([
			[
				'ACCOUNT_API_TOKENS_WRITE',
				'manages API tokens, which devflare leaves out of every token it makes: a token that can make tokens can make any token.'
			],
			[
				'MEMBERSHIPS_READ',
				'applies only to com.cloudflare.api.user, which devflare cannot place in an account-owned token.'
			],
			[
				'WORKERS_R2_STORAGE_BUCKET_ITEM_READ',
				'applies only to com.cloudflare.edge.r2.bucket, which devflare cannot place in an account-owned token.'
			],
			[
				'BILLING_WRITE',
				'is a group Cloudflare says the bootstrap token may not grant (is_selectable is false).'
			]
		])
	})
})

describe('buildScopedTokenPolicies', () => {
	test("places account-scoped groups on the account alone: the plan's routine token", () => {
		const resolved = resolveOrThrow(['ACCOUNT_SETTINGS_READ', 'D1_READ', 'WORKERS_R2_STORAGE_READ'])
		const { policies, placed } = buildScopedTokenPolicies(ACCOUNT_ID, resolved, {})

		expect(policies).toEqual([
			{
				effect: 'allow',
				resources: { [`${ACCOUNT}.${ACCOUNT_ID}`]: '*' },
				permission_groups: [
					{ id: 'g-acct-settings-read' },
					{ id: 'g-d1-read' },
					{ id: 'g-r2-read' }
				]
			}
		])
		expect(placed.every((entry) => entry.placement === 'account')).toBe(true)
	})

	test("places zone-scoped groups on each named zone, top-level: the plan's provisioning token", () => {
		const resolved = resolveOrThrow([
			'WORKERS_ADMIN',
			'D1_EDIT',
			'WORKERS_R2_STORAGE_EDIT',
			'QUEUES_EDIT',
			'ACCOUNT_SETTINGS_READ',
			'WORKERS_ROUTES_WRITE'
		])
		const { policies } = buildScopedTokenPolicies(ACCOUNT_ID, resolved, {
			zones: { kind: 'ids', ids: ['zone-example-com', 'zone-example-app'] }
		})

		expect(policies).toEqual([
			{
				effect: 'allow',
				resources: { [`${ACCOUNT}.${ACCOUNT_ID}`]: '*' },
				permission_groups: [
					{ id: 'g-workers-admin' },
					{ id: 'g-d1-write' },
					{ id: 'g-r2-write' },
					{ id: 'g-queues-write' },
					{ id: 'g-acct-settings-read' }
				]
			},
			{
				effect: 'allow',
				resources: {
					[`${ZONE}.zone-example-com`]: '*',
					[`${ZONE}.zone-example-app`]: '*'
				},
				permission_groups: [{ id: 'g-routes-write' }]
			}
		])
	})

	test("nests every zone under the account for --zones '*'", () => {
		const { policies } = buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['DNS_READ']), {
			zones: { kind: 'all' }
		})
		expect(policies[0].resources).toEqual({ [`${ACCOUNT}.${ACCOUNT_ID}`]: { [`${ZONE}.*`]: '*' } })
	})

	test('puts a flag published for the account and zones on the account when no zones are named', () => {
		for (const flag of ['ANALYTICS_READ', 'ZONE_SETTINGS_READ']) {
			const { policies } = buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow([flag]), {})
			expect(policies.map((policy) => policy.resources)).toEqual([
				{ [`${ACCOUNT}.${ACCOUNT_ID}`]: '*' }
			])
		}
	})

	test('puts it on the named zones ONLY when zones are named, two groups or one group with two scopes', () => {
		const twoGroups = buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['ANALYTICS_READ']), {
			zones: { kind: 'ids', ids: ['zone-a'] }
		})
		expect(twoGroups.policies).toEqual([
			{
				effect: 'allow',
				resources: { [`${ZONE}.zone-a`]: '*' },
				permission_groups: [{ id: 'g-analytics-read-zone' }]
			}
		])

		const oneGroup = buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['ZONE_SETTINGS_READ']), {
			zones: { kind: 'ids', ids: ['zone-a'] }
		})
		expect(oneGroup.policies).toEqual([
			{
				effect: 'allow',
				resources: { [`${ZONE}.zone-a`]: '*' },
				permission_groups: [{ id: 'g-zone-settings-read' }]
			}
		])
	})

	test('nests single-Worker groups under the account, keyed by script tag', () => {
		const { policies, placed } = buildScopedTokenPolicies(
			ACCOUNT_ID,
			resolveOrThrow(['INDIVIDUAL_WORKERS_EDITOR']),
			{ workerTags: ['tag-spike-a'] }
		)
		expect(policies).toEqual([
			{
				effect: 'allow',
				resources: { [`${ACCOUNT}.${ACCOUNT_ID}`]: { [`${WORKER}.tag-spike-a`]: '*' } },
				permission_groups: [{ id: 'g-worker-editor' }]
			}
		])
		expect(placed[0].placement).toBe('workers')
	})

	test('refuses a zone-scoped flag with no zones named, rather than reaching every zone', () => {
		expect(() =>
			buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['D1_READ', 'WORKERS_ROUTES_WRITE']), {})
		).toThrow('WORKERS_ROUTES_WRITE applies to zones. Name them with --zones')
	})

	test('refuses zones named for flags that apply to none', () => {
		expect(() =>
			assertPlacementsNamed(resolveOrThrow(['D1_READ']), { zones: true, workers: false })
		).toThrow('--zones names zones, but none of the flags applies to zones')
	})

	test('refuses a single-Worker flag with no Workers named, and Workers named for no such flag', () => {
		expect(() =>
			buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['INDIVIDUAL_WORKERS_EDITOR']), {})
		).toThrow('INDIVIDUAL_WORKERS_EDITOR applies to single Workers. Name them with --workers')
		expect(() =>
			buildScopedTokenPolicies(ACCOUNT_ID, resolveOrThrow(['D1_READ']), { workerTags: ['tag'] })
		).toThrow('--workers names Workers, but none of the flags applies to a single Worker')
	})
})

describe('parseTokenExpiry', () => {
	const now = new Date('2026-12-06T10:30:15.250Z')

	test('reads durations from now, to the whole second', () => {
		expect(formatTokenInstant(parseTokenExpiry('12h', now))).toBe('2026-12-06T22:30:15Z')
		expect(formatTokenInstant(parseTokenExpiry('30d', now))).toBe('2027-01-05T10:30:15Z')
		expect(formatTokenInstant(parseTokenExpiry('2w', now))).toBe('2026-12-20T10:30:15Z')
	})

	test('reads a date as the start of that day in UTC, and a timestamp with its offset', () => {
		expect(formatTokenInstant(parseTokenExpiry('2027-01-31', now))).toBe('2027-01-31T00:00:00Z')
		expect(formatTokenInstant(parseTokenExpiry('2027-01-31T19:00:00+01:00', now))).toBe(
			'2027-01-31T18:00:00Z'
		)
	})

	test('refuses a timestamp without a time zone, a past instant, and anything else', () => {
		expect(() => parseTokenExpiry('2027-01-31T19:00:00', now)).toThrow('has no time zone')
		expect(() => parseTokenExpiry('2026-12-01', now)).toThrow('is not in the future')
		expect(() => parseTokenExpiry('0h', now)).toThrow('is not in the future')
		expect(() => parseTokenExpiry('next week', now)).toThrow('--expires takes a duration')
		expect(() => parseTokenExpiry('2027-02-30', now)).toThrow('is not a real date')
	})
})

describe('client-IP filter', () => {
	test('turns bare addresses into single-address ranges and keeps ranges', () => {
		expect(normalizeIpRange('203.0.113.7')).toBe('203.0.113.7/32')
		expect(normalizeIpRange('2001:db8::1')).toBe('2001:db8::1/128')
		expect(normalizeIpRange(' 203.0.113.0/24 ')).toBe('203.0.113.0/24')
		expect(normalizeIpRange('2001:db8::/32')).toBe('2001:db8::/32')
	})

	test('writes IPv6 in canonical form, so what is sent is what a read-back compares', () => {
		expect(normalizeIpRange('2001:DB8:0:0:0:0:0:1')).toBe('2001:db8::1/128')
		expect(normalizeIpRange('2001:0db8::/32')).toBe('2001:db8::/32')
		expect(normalizeIpRange('::ffff:203.0.113.7')).toBe('::ffff:cb00:7107/128')
		expect(normalizeIpRange('0.0.0.0/0')).toBe('0.0.0.0/0')
	})

	test('refuses a range with bits set below its prefix and names the range it meant', () => {
		expect(() => normalizeIpRange('203.0.113.7/24')).toThrow(
			'"203.0.113.7/24" has bits set below its /24 prefix; the range it names is 203.0.113.0/24'
		)
		expect(() => normalizeIpRange('2001:db8::1/32')).toThrow('the range it names is 2001:db8::/32')
	})

	test('refuses what is not an address, and a prefix too long for its family', () => {
		expect(() => normalizeIpRange('example.com')).toThrow(
			'"example.com" is not an IP address or CIDR range'
		)
		expect(() => normalizeIpRange('203.0.113.0/33')).toThrow('prefix length outside 0–32')
		expect(() => normalizeIpRange('203.0.113.0/24/1')).toThrow('is not an IP address')
	})

	test('builds Cloudflare’s request_ip condition, and nothing when no list is given', () => {
		expect(buildIpCondition(['203.0.113.7', '203.0.113.7/32'], ['203.0.113.8'])).toEqual({
			request_ip: { in: ['203.0.113.7/32'], not_in: ['203.0.113.8/32'] }
		})
		expect(buildIpCondition([], [])).toBeUndefined()
	})
})

describe('looksLikeSecret and quoteForMessage', () => {
	const tokenShaped = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7d'

	test('recognise a token-shaped value and never quote it', () => {
		expect(looksLikeSecret(tokenShaped)).toBe(true)
		expect(looksLikeSecret('cfat_fake0123456789')).toBe(true)
		expect(quoteForMessage(tokenShaped)).toBe(
			'a value shaped like a token (36 characters, not shown)'
		)
		expect(quoteForMessage(tokenShaped)).not.toContain(tokenShaped)
	})

	test('quote flags, zone names, addresses and short names as typed', () => {
		for (const value of [
			'WORKERS_R2_STORAGE_BUCKET_ITEM_READ',
			'workers_r2_storage_bucket_item_read',
			'example.com',
			'2001:db8::1',
			'preview'
		]) {
			expect(looksLikeSecret(value)).toBe(false)
			expect(quoteForMessage(value)).toBe(`"${value}"`)
		}
	})

	test('keep a token-shaped value out of the IP and expiry messages', () => {
		expect(() => normalizeIpRange(tokenShaped)).toThrow('a value shaped like a token')
		expect(() => parseTokenExpiry(tokenShaped, new Date())).toThrow('a value shaped like a token')
	})
})

describe('describeTokenResources', () => {
	test('names the account, every zone, a zone either way it is written, a Worker, and anything else raw', () => {
		expect(
			describeTokenResources({
				[`${ACCOUNT}.acc`]: '*',
				[`${ZONE}.zone-a`]: '*',
				'com.cloudflare.edge.r2.bucket.acc_default_media': '*'
			})
		).toEqual(['account acc', 'zone zone-a', 'com.cloudflare.edge.r2.bucket.acc_default_media'])
		expect(
			describeTokenResources({
				[`${ACCOUNT}.acc`]: { [`${ZONE}.*`]: '*', [`${ZONE}.zone-b`]: '*', [`${WORKER}.tag`]: '*' }
			})
		).toEqual(['every zone in account acc', 'zone zone-b', 'Worker tag in account acc'])
	})
})

describe('compareCreatedToken', () => {
	const requested = {
		policies: [
			{
				effect: 'allow' as const,
				resources: { [`${ACCOUNT}.acc`]: '*' },
				permission_groups: [{ id: 'g-d1-read' }]
			},
			{
				effect: 'allow' as const,
				resources: { [`${ZONE}.zone-a`]: '*' },
				permission_groups: [{ id: 'g-routes-write' }]
			}
		],
		expiresOn: new Date('2027-01-31T00:00:00Z'),
		condition: { request_ip: { in: ['203.0.113.7/32'] } }
	}

	test('agrees when Cloudflare nests the zone under the account and names the groups', () => {
		expect(
			compareCreatedToken(requested, {
				id: 't',
				name: 'devflare-x',
				expiresOn: new Date('2027-01-31T00:00:00Z'),
				condition: { requestIpIn: ['203.0.113.7/32'] },
				policies: [
					{
						effect: 'allow',
						resources: { [`${ACCOUNT}.acc`]: '*' },
						permissionGroups: [{ id: 'g-d1-read' }]
					},
					{
						effect: 'allow',
						resources: { [`${ACCOUNT}.acc`]: { [`${ZONE}.zone-a`]: '*' } },
						permissionGroups: [{ id: 'g-routes-write', name: 'Workers Routes Write' }]
					}
				]
			})
		).toEqual([])
	})

	test('treats a deny policy on an asked-for grant as a difference', () => {
		const allowOnly = { policies: [requested.policies[0]] }
		expect(
			compareCreatedToken(allowOnly, {
				id: 't',
				name: 'devflare-x',
				policies: [
					{
						effect: 'deny',
						resources: { [`${ACCOUNT}.acc`]: '*' },
						permissionGroups: [{ id: 'g-d1-read' }]
					}
				]
			})
		).toEqual([
			'missing: allow g-d1-read on account acc',
			'not asked for: deny g-d1-read on account acc'
		])
	})

	test('counts groups in a policy with no readable resource as extra, never as nothing', () => {
		const allowOnly = { policies: [requested.policies[0]] }
		const stored = {
			id: 't',
			name: 'devflare-x',
			policies: [
				{
					effect: 'allow' as const,
					resources: { [`${ACCOUNT}.acc`]: '*' },
					permissionGroups: [{ id: 'g-d1-read' }]
				},
				{
					effect: 'allow' as const,
					resources: { [`${ACCOUNT}.acc`]: {} },
					permissionGroups: [{ id: 'g-d1-write' }]
				},
				{ effect: 'allow' as const, permissionGroups: [{ id: 'g-queues-write' }] }
			]
		}
		expect(compareCreatedToken(allowOnly, stored)).toEqual([
			'not asked for: allow g-d1-write on a resource devflare could not read',
			'not asked for: allow g-queues-write on a resource devflare could not read'
		])
	})

	test('reads a lost deny list as a difference, and an IPv6 range Cloudflare re-spelled as none', () => {
		const withDeny = {
			policies: [requested.policies[0]],
			condition: { request_ip: { in: ['2001:db8::1/128'], not_in: ['203.0.113.9/32'] } }
		}
		const base = {
			id: 't',
			name: 'devflare-x',
			policies: [
				{
					effect: 'allow',
					resources: { [`${ACCOUNT}.acc`]: '*' },
					permissionGroups: [{ id: 'g-d1-read' }]
				}
			]
		}
		expect(
			compareCreatedToken(withDeny, { ...base, condition: { requestIpIn: ['2001:DB8:0::1/128'] } })
		).toEqual(['denied IPs: asked for [203.0.113.9/32], stored []'])
		expect(
			compareCreatedToken(withDeny, {
				...base,
				condition: { requestIpIn: ['2001:DB8:0::1/128'], requestIpNotIn: ['203.0.113.9/32'] }
			})
		).toEqual([])
	})

	test('names each missing and extra grant, a different expiry, and a lost IP filter', () => {
		expect(
			compareCreatedToken(requested, {
				id: 't',
				name: 'devflare-x',
				policies: [
					{
						effect: 'allow',
						resources: { [`${ACCOUNT}.acc`]: '*' },
						permissionGroups: [{ id: 'g-d1-read' }, { id: 'g-d1-write' }]
					}
				]
			})
		).toEqual([
			'missing: allow g-routes-write on zone zone-a',
			'not asked for: allow g-d1-write on account acc',
			'expiry: asked for 2027-01-31T00:00:00Z, stored never',
			'allowed IPs: asked for [203.0.113.7/32], stored []'
		])
	})
})
