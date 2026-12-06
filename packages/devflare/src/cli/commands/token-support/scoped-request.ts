import {
	assertPlacementsNamed,
	buildIpCondition,
	buildScopedTokenPolicies,
	type PermissionPlacement,
	type PlacedPermissionGroup,
	parseTokenExpiry,
	resolvePermissionFlags,
	splitListOption,
	type TokenCreateCondition,
	type TokenCreatePolicy,
	type ZoneSelection
} from '../../../cloudflare/token-permissions'
import type { AccountTokenPermissionGroup } from '../../../cloudflare/types'
import type { ParsedArgs } from '../../index'

/*
	──────────────────────────────────────────────────────────────────────────────
	              The options that narrow a token made with --new
	──────────────────────────────────────────────────────────────────────────────
	Reads `--flags`, `--zones`, `--workers`, `--expires`, `--allow-ip`,
	`--deny-ip` and `--dry-run` into one checked request, then plans the token's
	policies against Cloudflare's permission groups. Every refusal names what to
	type instead.

	→ KEY: without `--flags` the token keeps Devflare's fixed wide set, exactly as
	  before; `--expires` and the IP options narrow either kind.
*/

/** The scoping options of `--new`, checked, with nothing looked up yet. */
export interface ScopedTokenOptions {
	/** The permission names typed with `--flags`; undefined for Devflare's fixed set. */
	flags?: string[]
	/** `--zones`: every zone (`'*'`), or zone names and ids as typed. */
	zones?: '*' | string[]
	/** `--workers`: Worker names and script tags as typed. */
	workers?: string[]
	/** When the token stops working. */
	expiresOn?: Date
	/** The client-IP filter. */
	condition?: TokenCreateCondition
	/** Print the request instead of creating the token. */
	dryRun: boolean
}

/** The option names only `--new` takes. */
export const NEW_ONLY_OPTIONS = [
	'flags',
	'zones',
	'workers',
	'expires',
	'allow-ip',
	'deny-ip',
	'dry-run'
] as const

/** A 32-character lowercase hex string: the shape of a zone id and a Worker script tag. */
const CLOUDFLARE_ID_PATTERN = /^[0-9a-f]{32}$/

/** Read a list option; `undefined` when absent, an error when given with nothing in it. */
function readListOption(
	options: ParsedArgs['options'],
	key: string,
	example: string
): string[] | undefined {
	const value = options[key]
	if (value === undefined) {
		return undefined
	}

	const items = typeof value === 'string' ? splitListOption(value) : []
	if (items.length === 0) {
		throw new Error(`--${key} needs a comma-separated list, e.g. --${key} ${example}.`)
	}
	return items
}

/**
 * @description Read and check the scoping options of `--new`.
 *
 * Checks shape only; nothing is looked up. Zone and Worker names are resolved
 * later, and only when a flag needs them.
 *
 * @param options - the parsed options.
 * @param now - the current time, for `--expires` durations.
 * @returns the checked options.
 * @throws with a sentence naming the fix: an empty list, `--zones` or `--workers` without
 *   `--flags`, `--flags` beside `--all-flags`, `'*'` mixed with zone names, a bad expiry or
 *   address.
 */
export function readScopedTokenOptions(
	options: ParsedArgs['options'],
	now: Date
): ScopedTokenOptions {
	const flags = readListOption(options, 'flags', 'D1_READ,WORKERS_SCRIPTS_READ')
	const zoneValues = readListOption(options, 'zones', 'example.com')
	const workers = readListOption(options, 'workers', 'my-worker')
	const allowIp = readListOption(options, 'allow-ip', '203.0.113.7') ?? []
	const denyIp = readListOption(options, 'deny-ip', '203.0.113.0/24') ?? []

	if (flags && options['all-flags'] !== undefined) {
		throw new Error(
			'--flags names the permissions, --all-flags takes every one; use one or the other.'
		)
	}

	if ((zoneValues || workers) && !flags) {
		throw new Error(
			'--zones and --workers place the permissions named with --flags; add --flags, or leave them out for the fixed set.'
		)
	}

	let zones: ScopedTokenOptions['zones']
	if (zoneValues) {
		if (zoneValues.includes('*') && zoneValues.length > 1) {
			throw new Error("--zones '*' means every zone; do not list zones beside it.")
		}
		zones = zoneValues.includes('*') ? '*' : zoneValues
	}

	const expiresValue = options.expires
	if (expiresValue === true) {
		throw new Error('--expires needs a value, e.g. --expires 30d or --expires 2027-01-31.')
	}
	const expiresOn =
		typeof expiresValue === 'string' ? parseTokenExpiry(expiresValue, now) : undefined

	const dryRun = options['dry-run']
	if (dryRun !== undefined && dryRun !== true) {
		throw new Error(
			`--dry-run takes no value; "${dryRun}" looks like an argument that belongs elsewhere.`
		)
	}

	const condition = buildIpCondition(allowIp, denyIp)
	return {
		...(flags ? { flags } : {}),
		...(zones ? { zones } : {}),
		...(workers ? { workers } : {}),
		...(expiresOn ? { expiresOn } : {}),
		...(condition ? { condition } : {}),
		dryRun: dryRun === true
	}
}

/** Lookups a scoped token may need, injectable so planning is testable without Cloudflare. */
export interface ScopedTokenLookups {
	/** The id of the zone with exactly this name, or undefined when none is visible. */
	findZoneId(name: string): Promise<string | undefined>
	/** Every Worker script's name and tag. */
	listWorkerTags(): Promise<Array<{ name: string; tag: string }>>
}

/** A planned scoped token: the request's policies, and how to describe each placement. */
export interface ScopedTokenPlan {
	policies: TokenCreatePolicy[]
	placed: PlacedPermissionGroup[]
	/** Each requested flag that matched through the Edit/Write fallback, as `typed → used`. */
	aliases: string[]
	/** What each placement reaches, as a phrase for the summary, names beside ids. */
	placementLabels: Record<PermissionPlacement, string>
}

/** A resolved id with the name it was given as, e.g. `zone example.com (0123…)`. */
function labelled(kind: string, id: string, labels: Map<string, string>): string {
	const name = labels.get(id)
	return name ? `${kind} ${name} (${id})` : `${kind} ${id}`
}

/** Turn the requested flags' rejections into one message, or nothing when there are none. */
function rejectionMessage(rejected: ReturnType<typeof resolvePermissionFlags>['rejected']): string {
	const lines = rejected.map((rejection) => {
		const hint =
			rejection.suggestions.length > 0 ? ` Similar flags: ${rejection.suggestions.join(', ')}.` : ''
		return `  ${rejection.requested} ${rejection.reason}${hint}`
	})
	return [
		`${rejected.length === 1 ? 'This flag' : 'These flags'} cannot be used:`,
		...lines,
		'Run devflare tokens --list-flags to see every flag this account offers.'
	].join('\n')
}

/** Resolve `--zones` values to zone ids, keeping the names they were given as. */
async function resolveZones(
	zones: '*' | string[],
	lookups: ScopedTokenLookups,
	labels: Map<string, string>
): Promise<ZoneSelection> {
	if (zones === '*') {
		return { kind: 'all' }
	}

	const ids: string[] = []
	for (const value of zones) {
		if (CLOUDFLARE_ID_PATTERN.test(value)) {
			ids.push(value)
			continue
		}

		const id = await lookups.findZoneId(value)
		if (!id) {
			throw new Error(
				`No zone named ${value} is visible to the bootstrap token. Check the name (a zone-scoped permission covers a whole zone, so name the zone's apex), or pass the zone's id instead: the bootstrap token needs Zone Read to look names up.`
			)
		}
		ids.push(id)
		labels.set(id, value)
	}
	return { kind: 'ids', ids: Array.from(new Set(ids)) }
}

/** Resolve `--workers` values to script tags, keeping the names they were given as. */
async function resolveWorkers(
	workers: string[],
	lookups: ScopedTokenLookups,
	labels: Map<string, string>
): Promise<string[]> {
	const tags: string[] = []
	let scripts: Array<{ name: string; tag: string }> | undefined
	for (const value of workers) {
		// A script tag is 32 hex characters; a Worker whose NAME has that shape must be given
		// by its tag, which it then is anyway.
		if (CLOUDFLARE_ID_PATTERN.test(value)) {
			tags.push(value)
			continue
		}

		scripts ??= await lookups.listWorkerTags()
		const script = scripts.find((candidate) => candidate.name === value)
		if (!script) {
			throw new Error(
				`No Worker named ${value} is visible to the bootstrap token. A token can name only a Worker that exists. Check the name, or pass its script tag instead: the bootstrap token needs Workers Scripts Read to look names up.`
			)
		}
		tags.push(script.tag)
		labels.set(script.tag, value)
	}
	return Array.from(new Set(tags))
}

/**
 * @description Plan a scoped token's policies: resolve the flags, then the zones and Workers
 * the resolved flags need, then build the policies.
 *
 * @param accountId - the account the token belongs to.
 * @param permissionGroups - Cloudflare's permission groups for the account.
 * @param scoped - the checked options; `flags` must be set.
 * @param lookups - how to find zone ids and script tags by name.
 * @returns the policies, each group's placement, the aliases used, and the name labels.
 * @throws when a flag is rejected, a name cannot be resolved, or a placement is missing or
 *   unused (see `buildScopedTokenPolicies`).
 */
export async function planScopedToken(
	accountId: string,
	permissionGroups: AccountTokenPermissionGroup[],
	scoped: ScopedTokenOptions & { flags: string[] },
	lookups: ScopedTokenLookups
): Promise<ScopedTokenPlan> {
	const resolution = resolvePermissionFlags(scoped.flags, permissionGroups)
	if (resolution.rejected.length > 0) {
		throw new Error(rejectionMessage(resolution.rejected))
	}

	// Refuse a missing or unused --zones / --workers before spending a request on a lookup.
	assertPlacementsNamed(resolution.resolved, {
		zones: scoped.zones !== undefined,
		workers: scoped.workers !== undefined
	})

	const zoneLabels = new Map<string, string>()
	const workerLabels = new Map<string, string>()
	const zones = scoped.zones ? await resolveZones(scoped.zones, lookups, zoneLabels) : undefined
	const workerTags = scoped.workers
		? await resolveWorkers(scoped.workers, lookups, workerLabels)
		: undefined

	const { policies, placed } = buildScopedTokenPolicies(accountId, resolution.resolved, {
		...(zones ? { zones } : {}),
		...(workerTags ? { workerTags } : {})
	})

	return {
		policies,
		placed,
		aliases: resolution.resolved.flatMap((flag) =>
			flag.aliasOf ? [`${flag.aliasOf} → ${flag.flag}`] : []
		),
		placementLabels: {
			account: `account ${accountId}`,
			zones:
				zones?.kind === 'all'
					? 'every zone in the account'
					: (zones?.ids ?? []).map((id) => labelled('zone', id, zoneLabels)).join(', '),
			workers: (workerTags ?? []).map((tag) => labelled('Worker', tag, workerLabels)).join(', ')
		}
	}
}
