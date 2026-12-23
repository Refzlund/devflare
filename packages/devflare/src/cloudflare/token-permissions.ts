import { isIP } from 'node:net'
import type { AccountOwnedAPIToken, AccountTokenPermissionGroup } from './types'

/*
	──────────────────────────────────────────────────────────────────────────────
	                Chosen permissions for an account-owned token
	──────────────────────────────────────────────────────────────────────────────
	`devflare tokens --new <name> --flags …` makes a token with exactly the
	permission groups named, instead of Devflare's fixed wide set. Everything here
	is pure: it turns the names a person typed, plus Cloudflare's own list of
	permission groups, into the `policies` and `condition` of a create request,
	turns a stored token's policies back into readable lines, and compares what
	was asked for with what Cloudflare stored.

	→ KEY: a flag's spelling is DERIVED from the permission group's Cloudflare name
	  (`D1 Read` → `D1_READ`), read live from the permission-groups API. Nothing
	  here keeps a table of ids or names, so a group Cloudflare adds is a flag the
	  day it ships, and a renamed group stops matching loudly rather than silently.
	→ KEY: each group goes on the resource its own `scopes` say it applies to. An
	  account-scoped group goes on the account; a zone-scoped group goes on the
	  zones named with `--zones`; a single-Worker group on the Workers named with
	  `--workers`. A group whose resource was not named is REFUSED, so a token can
	  never reach every zone because a list was forgotten.
	→ GOTCHA: the dashboard says "Edit" where the API says "Write" (the dashboard's
	  "D1 Edit" is the API's `D1 Write`). `D1_EDIT` therefore falls back to
	  `D1_WRITE` when no group is literally named `D1 Edit`, and the output says
	  which group it picked. A literal match always wins: Cloudflare does name a few
	  groups "… Edit" (`Zone DNS Edit`), and those match as typed.
	→ GOTCHA: the single-Worker resource key is NOT in Cloudflare's API reference
	  (read 2026-12-06). `com.cloudflare.edge.worker.script.<script tag>`, nested
	  under the account, comes from a token the dashboard made, as reported in
	  alchemy-run/alchemy#2458 (merged 2026-10-23) and taraxvoid/voidflow#179: the
	  key takes the script's TAG, not its name (a name is accepted and the token is
	  then refused), and a top-level key makes Cloudflare answer 500. That is why
	  the command reads every scoped token back after creating it and deletes it
	  when what Cloudflare stored differs from what was asked for.
*/

export const ACCOUNT_SCOPE = 'com.cloudflare.api.account'
export const ZONE_SCOPE = 'com.cloudflare.api.account.zone'
/** The scope, and the resource-key prefix, of a permission group for one Worker. */
export const WORKER_SCRIPT_SCOPE = 'com.cloudflare.edge.worker.script'

const TOKEN_MANAGEMENT_GROUP_NAME = /^Account API Tokens\b/i
const PLACEABLE_SCOPES = new Set([ACCOUNT_SCOPE, ZONE_SCOPE, WORKER_SCRIPT_SCOPE])

/** Where a permission group sits in a token: on the account, on zones, or on single Workers. */
export type PermissionPlacement = 'account' | 'zones' | 'workers'

/** One requested flag, matched to the permission groups it stands for. */
export interface ResolvedPermissionFlag {
	/** What the person typed, unchanged. */
	requested: string
	/** The canonical flag the request matched, e.g. `D1_WRITE`. */
	flag: string
	/**
	 * Set when the request matched only through the Edit/Write fallback: the flag
	 * that was typed (`D1_EDIT`) and found nothing under its own name.
	 */
	aliasOf?: string
	/**
	 * Every Cloudflare permission group that carries this flag's name and can be
	 * placed. Usually one; Cloudflare publishes some names twice, once per scope,
	 * and both are kept so each lands on its own resource.
	 */
	groups: AccountTokenPermissionGroup[]
}

/** A requested flag that could not be used, and why. */
export interface RejectedPermissionFlag {
	/** What the person typed, unchanged. */
	requested: string
	/** A sentence a person can act on, written to follow the flag (`D1_EDIT matches …`). */
	reason: string
	/** Flags with a similar name, when the request matched nothing at all. */
	suggestions: string[]
}

/** The outcome of matching a `--flags` list against Cloudflare's permission groups. */
export interface PermissionFlagResolution {
	resolved: ResolvedPermissionFlag[]
	rejected: RejectedPermissionFlag[]
}

/** A policy in the shape `POST /accounts/{id}/tokens` takes. */
export interface TokenCreatePolicy {
	effect: 'allow'
	resources: Record<string, unknown>
	permission_groups: Array<{ id: string }>
}

/** The client-IP condition in the shape `POST /accounts/{id}/tokens` takes. */
export interface TokenCreateCondition {
	request_ip: {
		in?: string[]
		not_in?: string[]
	}
}

/** One permission group, and the resource a built policy put it on. */
export interface PlacedPermissionGroup {
	group: AccountTokenPermissionGroup
	placement: PermissionPlacement
}

/** Which zones zone-scoped groups reach: named zone ids, or every zone in the account. */
export type ZoneSelection = { kind: 'all' } | { kind: 'ids'; ids: string[] }

/** The resources a scoped token's groups may be placed on, beyond the account itself. */
export interface TokenResourceSelection {
	/** Required when any group is zone-scoped. */
	zones?: ZoneSelection
	/** Script tags; required when any group is scoped to a single Worker. */
	workerTags?: string[]
}

/**
 * @description Turn a Cloudflare permission group's name into its flag spelling.
 *
 * Upper case, with every run of characters that are not letters or digits
 * collapsed to one underscore: `Workers R2 Storage Write` → `WORKERS_R2_STORAGE_WRITE`,
 * `Workers Metadata Read-Only` → `WORKERS_METADATA_READ_ONLY`. The same function
 * normalises what a person types, so `d1 read`, `D1-Read` and `D1_READ` are one flag.
 *
 * @param name - a permission group's display name, or a flag as typed.
 * @returns the canonical flag; an empty string when `name` holds no letters or digits.
 */
export function permissionFlagName(name: string): string {
	return name
		.trim()
		.toUpperCase()
		.replace(/[^A-Z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
}

/**
 * @description Split a comma-separated option value into its trimmed, non-empty items.
 *
 * @param value - e.g. `"D1_READ, D1_WRITE"` as one argument, or the joined form the
 *   argument parser produces for `--flags D1_READ, D1_WRITE`.
 * @returns the items in order, duplicates kept (callers decide what a duplicate means).
 */
export function splitListOption(value: string): string[] {
	return value
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean)
}

/** The scopes of a group, trimmed. */
function scopesOf(group: AccountTokenPermissionGroup): string[] {
	return group.scopes.map((scope) => scope.trim())
}

/** Whether an account-owned token can carry this group on a resource devflare can name. */
function hasPlaceableScope(group: AccountTokenPermissionGroup): boolean {
	return scopesOf(group).some((scope) => PLACEABLE_SCOPES.has(scope))
}

/**
 * @description A short phrase naming the resources a group applies to, for listings.
 *
 * @param group - a permission group.
 * @returns e.g. `account`, `zones`, `account, zones`, `single Workers`, or the raw
 *   scope for one devflare cannot place (`com.cloudflare.edge.r2.bucket`).
 */
export function describePermissionScopes(group: AccountTokenPermissionGroup): string {
	return scopesOf(group)
		.map((scope) => {
			if (scope === ACCOUNT_SCOPE) return 'account'
			if (scope === ZONE_SCOPE) return 'zones'
			if (scope === WORKER_SCRIPT_SCOPE) return 'single Workers'
			return scope
		})
		.join(', ')
}

/** Groups indexed by their flag spelling, in Cloudflare's listing order. */
function indexByFlag(
	groups: AccountTokenPermissionGroup[]
): Map<string, AccountTokenPermissionGroup[]> {
	const byFlag = new Map<string, AccountTokenPermissionGroup[]>()
	const seenIds = new Set<string>()
	for (const group of groups) {
		if (seenIds.has(group.id)) {
			continue
		}
		seenIds.add(group.id)

		const flag = permissionFlagName(group.name)
		if (!flag) {
			continue
		}
		byFlag.set(flag, [...(byFlag.get(flag) ?? []), group])
	}
	return byFlag
}

/** The Edit/Write counterpart of a flag, or undefined when it ends in neither. */
function editWriteCounterpart(flag: string): string | undefined {
	if (flag.endsWith('_EDIT')) {
		return `${flag.slice(0, -'_EDIT'.length)}_WRITE`
	}
	if (flag.endsWith('_WRITE')) {
		return `${flag.slice(0, -'_WRITE'.length)}_EDIT`
	}
	return undefined
}

/**
 * Up to six known flags that look like what was typed, for an error message: flags
 * that start with the request's first word (`D1` in `D1_EDIT`) before flags that
 * merely contain it.
 */
function suggestFlags(requestedFlag: string, knownFlags: string[]): string[] {
	const firstWord = requestedFlag.split('_')[0]
	if (!firstWord) {
		return []
	}

	const startsWith = knownFlags.filter((flag) => flag.startsWith(`${firstWord}_`))
	const contains = knownFlags.filter(
		(flag) => !flag.startsWith(`${firstWord}_`) && flag.split('_').includes(firstWord)
	)
	return [...startsWith, ...contains].slice(0, 6)
}

/**
 * @description Match each requested flag to the Cloudflare permission groups it names.
 *
 * A flag matches every group whose name normalises to it (see
 * {@link permissionFlagName}). A flag ending in `_EDIT` that matches nothing is
 * retried as `_WRITE`, and the other way round. A match is rejected, with the
 * reason, when it is one of Cloudflare's token-management groups (a token made by
 * another token may not carry them), when Cloudflare marks every matching group
 * unselectable for the bootstrap token, or when no matching group applies to the
 * account, a zone or a single Worker.
 *
 * @param requested - the flags as typed, in order. A flag requested twice resolves once.
 * @param permissionGroups - Cloudflare's list for the account
 *   (`GET /accounts/{id}/tokens/permission_groups`).
 * @returns the matches, and the rejections with suggestions.
 */
export function resolvePermissionFlags(
	requested: string[],
	permissionGroups: AccountTokenPermissionGroup[]
): PermissionFlagResolution {
	const byFlag = indexByFlag(permissionGroups)
	const knownFlags = Array.from(byFlag.keys()).sort()
	const resolved: ResolvedPermissionFlag[] = []
	const rejected: RejectedPermissionFlag[] = []
	const resolvedFlags = new Set<string>()

	for (const request of requested) {
		const requestedFlag = permissionFlagName(request)
		if (!requestedFlag) {
			rejected.push({ requested: request, reason: 'is not a permission name.', suggestions: [] })
			continue
		}

		let flag = requestedFlag
		let aliasOf: string | undefined
		if (!byFlag.has(flag)) {
			const counterpart = editWriteCounterpart(flag)
			if (counterpart && byFlag.has(counterpart)) {
				aliasOf = requestedFlag
				flag = counterpart
			}
		}

		const candidates = byFlag.get(flag)
		if (!candidates) {
			rejected.push({
				requested: request,
				reason: 'matches no permission group on this account.',
				suggestions: suggestFlags(requestedFlag, knownFlags)
			})
			continue
		}

		if (candidates.some((group) => TOKEN_MANAGEMENT_GROUP_NAME.test(group.name))) {
			rejected.push({
				requested: request,
				reason:
					'manages API tokens, which devflare leaves out of every token it makes: a token that can make tokens can make any token.',
				suggestions: []
			})
			continue
		}

		const placeable = candidates.filter(hasPlaceableScope)
		if (placeable.length === 0) {
			const scopes = Array.from(new Set(candidates.flatMap(scopesOf))).join(', ')
			rejected.push({
				requested: request,
				reason: `applies only to ${scopes}, which devflare cannot place in an account-owned token.`,
				suggestions: []
			})
			continue
		}

		const selectable = placeable.filter((group) => group.is_selectable !== false)
		if (selectable.length === 0) {
			rejected.push({
				requested: request,
				reason:
					'is a group Cloudflare says the bootstrap token may not grant (is_selectable is false).',
				suggestions: []
			})
			continue
		}

		if (resolvedFlags.has(flag)) {
			continue
		}
		resolvedFlags.add(flag)
		resolved.push({ requested: request, flag, ...(aliasOf ? { aliasOf } : {}), groups: selectable })
	}

	return { resolved, rejected }
}

/** Where the resolved flags' groups go, and which flags cannot go anywhere without a list. */
interface GroupPlacement {
	byPlacement: Record<PermissionPlacement, AccountTokenPermissionGroup[]>
	/** Flags that apply only to zones, so they need `--zones`. */
	zoneOnlyFlags: string[]
	/** Flags that apply only to single Workers, so they need `--workers`. */
	workerFlags: string[]
}

/**
 * @description Decide which resource each resolved flag's groups go on.
 *
 * A group that applies only to single Workers goes on the Workers. Of the rest, a flag that
 * applies only to the account goes on the account and one that applies only to zones on the
 * zones. A flag Cloudflare publishes for BOTH (one group listing both scopes, or two groups
 * sharing a name) goes on the zones when zones are named and on the account otherwise, never
 * on both, so naming zones can only narrow it.
 *
 * @param resolved - the resolved flags.
 * @param zonesNamed - whether `--zones` was given.
 */
function placeGroups(resolved: ResolvedPermissionFlag[], zonesNamed: boolean): GroupPlacement {
	const placement: GroupPlacement = {
		byPlacement: { account: [], zones: [], workers: [] },
		zoneOnlyFlags: [],
		workerFlags: []
	}

	for (const flag of resolved) {
		const isWorkerOnly = (group: AccountTokenPermissionGroup) => {
			const scopes = scopesOf(group)
			return (
				scopes.includes(WORKER_SCRIPT_SCOPE) &&
				!scopes.includes(ACCOUNT_SCOPE) &&
				!scopes.includes(ZONE_SCOPE)
			)
		}
		const workerGroups = flag.groups.filter(isWorkerOnly)
		const rest = flag.groups.filter((group) => !isWorkerOnly(group))
		const accountCapable = rest.filter((group) => scopesOf(group).includes(ACCOUNT_SCOPE))
		const zoneCapable = rest.filter((group) => scopesOf(group).includes(ZONE_SCOPE))

		if (workerGroups.length > 0) {
			placement.byPlacement.workers.push(...workerGroups)
			placement.workerFlags.push(flag.flag)
		}

		if (accountCapable.length > 0 && zoneCapable.length > 0) {
			const target = zonesNamed ? 'zones' : 'account'
			placement.byPlacement[target].push(...(zonesNamed ? zoneCapable : accountCapable))
		} else if (zoneCapable.length > 0) {
			placement.byPlacement.zones.push(...zoneCapable)
			placement.zoneOnlyFlags.push(flag.flag)
		} else if (accountCapable.length > 0) {
			placement.byPlacement.account.push(...accountCapable)
		}
	}

	return placement
}

/**
 * @description Check that zones and Workers are named exactly when some resolved flag needs them.
 *
 * Run it before looking any name up, so a missing or unused list is refused without a
 * request; {@link buildScopedTokenPolicies} runs it again.
 *
 * @param resolved - the resolved flags.
 * @param named - whether `--zones` and `--workers` were given.
 * @throws when a zone- or Worker-scoped group has nothing named to go on, or when zones or
 *   Workers were named but no group applies to them (a list that does nothing is a sign the
 *   flags are not the ones meant).
 */
export function assertPlacementsNamed(
	resolved: ResolvedPermissionFlag[],
	named: { zones: boolean; workers: boolean }
): void {
	const { byPlacement, zoneOnlyFlags, workerFlags } = placeGroups(resolved, named.zones)

	if (zoneOnlyFlags.length > 0 && !named.zones) {
		const names = zoneOnlyFlags
		throw new Error(
			`${names.join(', ')} ${names.length === 1 ? 'applies' : 'apply'} to zones. Name them with ` +
				"--zones <zone,…> (a zone name or id), or --zones '*' for every zone in the account."
		)
	}
	if (named.zones && byPlacement.zones.length === 0) {
		throw new Error(
			'--zones names zones, but none of the flags applies to zones. Leave out --zones, or add the zone-scoped flags it was meant for.'
		)
	}
	if (workerFlags.length > 0 && !named.workers) {
		const names = workerFlags
		throw new Error(
			`${names.join(', ')} ${names.length === 1 ? 'applies' : 'apply'} to single Workers. Name them with --workers <worker,…> (a Worker name or script tag).`
		)
	}
	if (named.workers && byPlacement.workers.length === 0) {
		throw new Error(
			`--workers names Workers, but none of the flags applies to a single Worker (no permission group among them lists the scope ${WORKER_SCRIPT_SCOPE}). Run devflare tokens --list-flags to see which groups do.`
		)
	}
}

/**
 * @description Build the `policies` of a create request from resolved flags.
 *
 * One `allow` policy per placement: account-scoped groups over the account,
 * zone-scoped groups over the zones selected, single-Worker groups over the
 * Workers selected. A flag published for both the account and zones goes on the
 * zones when zones are selected and on the account otherwise (see `placeGroups`).
 * Named zones are top-level keys, as Cloudflare's own account-token example
 * writes them; every zone in the account, and single Workers, are nested under
 * the account key.
 *
 * @param accountId - the account the token belongs to.
 * @param resolved - the resolved flags.
 * @param selection - the zones and Workers named for this token, already resolved to ids.
 * @returns the policies, and each group with where it was placed, for the summary a
 *   person reads before and after the token is made.
 * @throws as {@link assertPlacementsNamed} does.
 */
export function buildScopedTokenPolicies(
	accountId: string,
	resolved: ResolvedPermissionFlag[],
	selection: TokenResourceSelection
): { policies: TokenCreatePolicy[]; placed: PlacedPermissionGroup[] } {
	const workerTags = selection.workerTags ?? []
	assertPlacementsNamed(resolved, {
		zones: selection.zones !== undefined,
		workers: workerTags.length > 0
	})
	const { byPlacement } = placeGroups(resolved, selection.zones !== undefined)

	const accountResource = `${ACCOUNT_SCOPE}.${accountId}`
	const policies: TokenCreatePolicy[] = []
	const placed: PlacedPermissionGroup[] = []
	const addPolicy = (placement: PermissionPlacement, resources: Record<string, unknown>): void => {
		const groups = byPlacement[placement]
		policies.push({
			effect: 'allow',
			resources,
			permission_groups: groups.map((group) => ({ id: group.id }))
		})
		placed.push(...groups.map((group) => ({ group, placement })))
	}

	if (byPlacement.account.length > 0) {
		addPolicy('account', { [accountResource]: '*' })
	}

	if (byPlacement.zones.length > 0 && selection.zones) {
		addPolicy(
			'zones',
			selection.zones.kind === 'all'
				? { [accountResource]: { [`${ZONE_SCOPE}.*`]: '*' } }
				: Object.fromEntries(selection.zones.ids.map((id) => [`${ZONE_SCOPE}.${id}`, '*']))
		)
	}

	if (byPlacement.workers.length > 0) {
		addPolicy('workers', {
			[accountResource]: Object.fromEntries(
				workerTags.map((tag) => [`${WORKER_SCRIPT_SCOPE}.${tag}`, '*'])
			)
		})
	}

	return { policies, placed }
}

const DURATION_PATTERN = /^(\d+)\s*(h|d|w)$/i
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const HOUR_MS = 60 * 60 * 1000
const DURATION_UNIT_MS: Record<string, number> = {
	h: HOUR_MS,
	d: 24 * HOUR_MS,
	w: 7 * 24 * HOUR_MS
}

/**
 * Whether a value that starts with `YYYY-MM-DD` names a day that exists; true for a value
 * with no date part (a duration), which has nothing to check.
 */
function isRealCalendarDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
	if (!match) {
		return true
	}

	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
	const probe = new Date(Date.UTC(year, month - 1, day))
	return (
		probe.getUTCFullYear() === year &&
		probe.getUTCMonth() === month - 1 &&
		probe.getUTCDate() === day
	)
}

/**
 * @description Read an `--expires` value as the instant the token stops working.
 *
 * Takes a duration from now (`12h`, `30d`, `8w`), a date (`2027-01-31`, read as
 * the START of that day in UTC), or a full ISO 8601 timestamp with a time zone
 * (`2027-01-31T18:00:00Z`, `2027-01-31T19:00:00+01:00`).
 *
 * @param value - the option's value.
 * @param now - the current time; a parameter so the result is testable.
 * @returns the expiry, whole seconds, always after `now`.
 * @throws when the value is none of those forms, a timestamp lacks a time zone (the
 *   machine's own zone would decide it silently), or the instant is not in the future.
 */
export function parseTokenExpiry(value: string, now: Date): Date {
	const trimmed = value.trim()
	let expiry: Date

	const duration = DURATION_PATTERN.exec(trimmed)
	if (duration) {
		const amount = Number(duration[1])
		const unit = duration[2].toLowerCase()
		expiry = new Date(now.getTime() + amount * DURATION_UNIT_MS[unit])
	} else if (DATE_ONLY_PATTERN.test(trimmed)) {
		expiry = new Date(`${trimmed}T00:00:00Z`)
	} else if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
		if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
			throw new Error(
				`--expires ${trimmed} has no time zone. End it with Z for UTC, or an offset such as +01:00.`
			)
		}
		expiry = new Date(trimmed)
	} else {
		throw new Error(
			`--expires takes a duration (12h, 30d, 8w), a date (2027-01-31) or a timestamp (2027-01-31T18:00:00Z); got ${quoteForMessage(trimmed)}.`
		)
	}

	// `new Date` rolls an impossible day over (2027-02-30 becomes 2 March) instead of failing,
	// so the calendar date as written is checked on its own.
	if (Number.isNaN(expiry.getTime()) || !isRealCalendarDate(trimmed)) {
		throw new Error(`--expires ${trimmed} is not a real date.`)
	}

	expiry.setUTCMilliseconds(0)
	if (expiry.getTime() <= now.getTime()) {
		throw new Error(`--expires ${trimmed} is not in the future.`)
	}

	return expiry
}

/**
 * @description Format an instant the way Cloudflare's token API writes `expires_on`.
 *
 * @returns RFC 3339 in UTC without fractional seconds, e.g. `2027-01-31T00:00:00Z`.
 */
export function formatTokenInstant(instant: Date): string {
	return instant.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * @description Whether a value has the shape of an API token rather than of a name, flag, zone
 * or address.
 *
 * Used to keep a bootstrap token that landed in the wrong place on the command line out of
 * error messages and token names. A Cloudflare token is a long run of URL-safe characters in
 * mixed case; flags (`D1_READ`), zone names (`example.com`) and addresses never are.
 *
 * @param value - any value from the command line.
 * @returns true for 32 or more of `[A-Za-z0-9_-]` holding both cases, or a value starting
 *   with a `cf…_` prefix.
 */
export function looksLikeSecret(value: string): boolean {
	const trimmed = value.trim()
	if (/^cf[a-z]{1,3}_[A-Za-z0-9_-]{8,}$/.test(trimmed)) {
		return true
	}
	return (
		trimmed.length >= 32 &&
		/^[A-Za-z0-9_-]+$/.test(trimmed) &&
		/[a-z]/.test(trimmed) &&
		/[A-Z]/.test(trimmed)
	)
}

/**
 * @description Quote a value for an error message, unless it looks like a secret.
 *
 * @param value - what the person typed.
 * @returns `"value"`, or `a value shaped like a token (40 characters, not shown)`.
 */
export function quoteForMessage(value: string): string {
	return looksLikeSecret(value)
		? `a value shaped like a token (${value.trim().length} characters, not shown)`
		: `"${value.trim()}"`
}

/** An IPv6 address as a 128-bit number. The address must already be valid. */
function ipv6ToBigInt(address: string): bigint {
	// The URL parser writes every valid IPv6 address in one canonical, all-hex form
	// (an embedded IPv4 tail becomes two hextets), which leaves only `::` to expand.
	const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1)
	const [head, tail] = canonical.includes('::') ? canonical.split('::') : [canonical, undefined]
	const headParts = head ? head.split(':') : []
	const tailParts = tail ? tail.split(':') : []
	const zeros = Array(8 - headParts.length - tailParts.length).fill('0')
	const hextets = tail === undefined ? headParts : [...headParts, ...zeros, ...tailParts]
	return hextets.reduce((value, hextet) => (value << 16n) | BigInt(`0x${hextet}`), 0n)
}

/** A 128-bit number as an IPv6 address, in the URL parser's canonical (RFC 5952) form. */
function bigIntToIpv6(value: bigint): string {
	const hextets = Array.from({ length: 8 }, (_, index) =>
		((value >> BigInt((7 - index) * 16)) & 0xffffn).toString(16)
	)
	return new URL(`http://[${hextets.join(':')}]`).hostname.slice(1, -1)
}

/** An IPv4 address and prefix as numbers: the address, and the network it names. */
function ipv4Network(address: string, prefix: number): { value: number; network: number } {
	const value = address.split('.').reduce((total, octet) => total * 256 + Number(octet), 0)
	const hostBits = 2 ** (32 - prefix)
	return { value, network: Math.floor(value / hostBits) * hostBits }
}

/** A 32-bit number as a dotted IPv4 address. */
function numberToIpv4(value: number): string {
	return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.')
}

/**
 * @description Check one client-IP filter entry and write it in canonical CIDR form.
 *
 * A bare address becomes a single-address range (`/32` for IPv4, `/128` for IPv6), since
 * Cloudflare's docs require CIDR notation, and IPv6 is lower-cased and compressed, so what
 * is sent is what a read-back compares against. A range with bits set below its prefix
 * (`203.0.113.7/24`) is refused rather than silently widened to its network.
 *
 * @param entry - an IPv4 or IPv6 address, or a CIDR range of either.
 * @returns the entry as a canonical CIDR range, e.g. `203.0.113.0/24`, `2001:db8::/32`.
 * @throws when the address is not valid, the prefix length is out of range for its family, or
 *   the address has host bits set below the prefix.
 */
export function normalizeIpRange(entry: string): string {
	const trimmed = entry.trim()
	const [address = '', prefixText, ...extra] = trimmed.split('/')
	const family = isIP(address)
	if (family === 0 || extra.length > 0) {
		throw new Error(`${quoteForMessage(trimmed)} is not an IP address or CIDR range.`)
	}

	const maxPrefix = family === 4 ? 32 : 128
	if (
		prefixText !== undefined &&
		(!/^\d{1,3}$/.test(prefixText) || Number(prefixText) > maxPrefix)
	) {
		throw new Error(`"${trimmed}" has a prefix length outside 0–${maxPrefix}.`)
	}
	const prefix = prefixText === undefined ? maxPrefix : Number(prefixText)

	if (family === 4) {
		const { value, network } = ipv4Network(address, prefix)
		if (value !== network) {
			throw new Error(
				`"${trimmed}" has bits set below its /${prefix} prefix; the range it names is ${numberToIpv4(network)}/${prefix}, so write that.`
			)
		}
		return `${numberToIpv4(value)}/${prefix}`
	}

	const value = ipv6ToBigInt(address)
	const hostMask = (1n << BigInt(128 - prefix)) - 1n
	if ((value & hostMask) !== 0n) {
		throw new Error(
			`"${trimmed}" has bits set below its /${prefix} prefix; the range it names is ${bigIntToIpv6(value & ~hostMask)}/${prefix}, so write that.`
		)
	}
	return `${bigIntToIpv6(value)}/${prefix}`
}

/**
 * The canonical form of an IP range read back from Cloudflare, for comparing with what was
 * sent; an entry that does not parse is kept as written, so it still shows as a difference.
 */
function canonicalStoredRange(entry: string): string {
	try {
		return normalizeIpRange(entry)
	} catch {
		// RECOVER: a malformed stored entry cannot equal anything devflare sent, which is the
		// comparison's answer; keeping its text makes the difference readable.
		return entry.trim()
	}
}

/**
 * @description Build the client-IP `condition` of a create request.
 *
 * @param allow - ranges the token may be used FROM; when any are given, every other
 *   address is refused.
 * @param deny - ranges the token may never be used from, even inside an allowed range.
 * @returns the condition, or `undefined` when neither list holds anything, so a request
 *   without a filter carries no `condition` key at all.
 * @throws when an entry is not a valid address or range.
 */
export function buildIpCondition(
	allow: string[],
	deny: string[]
): TokenCreateCondition | undefined {
	const allowed = Array.from(new Set(allow.map(normalizeIpRange)))
	const denied = Array.from(new Set(deny.map(normalizeIpRange)))
	if (allowed.length === 0 && denied.length === 0) {
		return undefined
	}

	return {
		request_ip: {
			...(allowed.length > 0 ? { in: allowed } : {}),
			...(denied.length > 0 ? { not_in: denied } : {})
		}
	}
}

/**
 * @description Describe a policy's `resources` as one readable line per resource.
 *
 * The lines are also the canonical form {@link compareCreatedToken} compares, so a
 * zone written top-level and the same zone nested under its account read the same.
 * A key this function does not know is shown as Cloudflare wrote it, so nothing a
 * token can reach is hidden.
 *
 * @param resources - a policy's `resources` object as the token API takes or returns it.
 * @returns e.g. `account 0123…`, `every zone in account 0123…`, `zone 4567…`,
 *   `Worker 89ab… in account 0123…`.
 */
export function describeTokenResources(resources: Record<string, unknown>): string[] {
	const lines: string[] = []
	for (const [key, value] of Object.entries(resources)) {
		const isAccountKey = key.startsWith(`${ACCOUNT_SCOPE}.`) && !key.startsWith(`${ZONE_SCOPE}.`)
		const accountId = isAccountKey ? key.slice(ACCOUNT_SCOPE.length + 1) : undefined

		if (accountId !== undefined && value !== null && typeof value === 'object') {
			for (const nestedKey of Object.keys(value as Record<string, unknown>)) {
				lines.push(describeResourceKey(nestedKey, accountId))
			}
			continue
		}

		if (accountId !== undefined) {
			lines.push(accountId === '*' ? 'every account' : `account ${accountId}`)
			continue
		}

		lines.push(describeResourceKey(key, undefined))
	}
	return lines
}

/** One resource key below (or beside) an account key, as a readable line. */
function describeResourceKey(key: string, accountId: string | undefined): string {
	const inAccount = accountId ? ` in account ${accountId}` : ''
	if (key === `${ZONE_SCOPE}.*`) {
		return accountId ? `every zone in account ${accountId}` : 'every zone'
	}
	if (key.startsWith(`${ZONE_SCOPE}.`)) {
		return `zone ${key.slice(ZONE_SCOPE.length + 1)}`
	}
	if (key.startsWith(`${WORKER_SCRIPT_SCOPE}.`)) {
		return `Worker ${key.slice(WORKER_SCRIPT_SCOPE.length + 1)}${inAccount}`
	}
	return `${key}${inAccount}`
}

/** Every (permission group, resource) pair a set of policies grants, as comparable strings. */
function grantsOf(
	policies: Array<{
		effect?: string
		resources?: Record<string, unknown>
		permissionGroups?: Array<{ id: string; name?: string }>
	}>
): Set<string> {
	const grants = new Set<string>()
	for (const policy of policies) {
		const effect = policy.effect ?? 'allow'
		const resources = describeTokenResources(policy.resources ?? {})
		// A policy whose resources read as nothing still holds its groups somewhere; count each
		// as a grant on an unreadable resource, so it shows as a difference rather than vanishing.
		for (const resource of resources.length > 0
			? resources
			: ['a resource devflare could not read']) {
			for (const group of policy.permissionGroups ?? []) {
				grants.add(`${effect} ${group.id} on ${resource}`)
			}
		}
	}
	return grants
}

/** The sorted, deduplicated form of an optional list, for comparing two lists as sets. */
function sortedSet(values: string[] | undefined): string {
	return Array.from(new Set(values ?? []))
		.sort()
		.join(', ')
}

/**
 * @description Compare a token Cloudflare stored with the request that made it.
 *
 * Compares grants (each permission group on each resource), not the JSON, so two
 * spellings of the same resource agree, and policies Cloudflare merged or split
 * still match. Compares the expiry to the second and each IP list as a set.
 *
 * @param requested - what the create request asked for.
 * @param stored - the token as `GET /accounts/{id}/tokens/{token_id}` returned it.
 * @returns one sentence per difference; empty when the token is exactly what was asked.
 */
export function compareCreatedToken(
	requested: {
		policies: TokenCreatePolicy[]
		expiresOn?: Date
		condition?: TokenCreateCondition
	},
	stored: AccountOwnedAPIToken
): string[] {
	const differences: string[] = []
	const asked = grantsOf(
		requested.policies.map((policy) => ({
			effect: policy.effect,
			resources: policy.resources,
			permissionGroups: policy.permission_groups
		}))
	)
	const got = grantsOf(stored.policies ?? [])

	for (const grant of asked) {
		if (!got.has(grant)) differences.push(`missing: ${grant}`)
	}
	for (const grant of got) {
		if (!asked.has(grant)) differences.push(`not asked for: ${grant}`)
	}

	const askedExpiry = requested.expiresOn ? formatTokenInstant(requested.expiresOn) : 'never'
	const storedExpiry = stored.expiresOn ? formatTokenInstant(stored.expiresOn) : 'never'
	if (askedExpiry !== storedExpiry) {
		differences.push(`expiry: asked for ${askedExpiry}, stored ${storedExpiry}`)
	}

	const askedIn = sortedSet(requested.condition?.request_ip.in)
	const storedIn = sortedSet(stored.condition?.requestIpIn?.map(canonicalStoredRange))
	if (askedIn !== storedIn) {
		differences.push(`allowed IPs: asked for [${askedIn}], stored [${storedIn}]`)
	}
	const askedNotIn = sortedSet(requested.condition?.request_ip.not_in)
	const storedNotIn = sortedSet(stored.condition?.requestIpNotIn?.map(canonicalStoredRange))
	if (askedNotIn !== storedNotIn) {
		differences.push(`denied IPs: asked for [${askedNotIn}], stored [${storedNotIn}]`)
	}

	return differences
}
