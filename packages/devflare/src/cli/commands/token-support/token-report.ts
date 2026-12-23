import {
	describePermissionScopes,
	describeTokenResources,
	formatTokenInstant,
	type PlacedPermissionGroup,
	permissionFlagName
} from '../../../cloudflare/token-permissions'
import type { AccountOwnedAPIToken, AccountTokenPermissionGroup } from '../../../cloudflare/types'
import { type CliTableColumn, type CliTheme, dim, green, renderTable } from '../../ui'

/*
	──────────────────────────────────────────────────────────────────────────────
	                    How tokens and permissions are shown
	──────────────────────────────────────────────────────────────────────────────
	Presentation only: what `--show`, `--list-flags` and the `--new` summary print,
	as lines for a terminal or as plain data for `--format json`. Everything a
	token can reach is shown, including resource keys devflare does not recognise.
*/

/** One grant of a token, as `--show` prints it and `--format json` returns it. */
export interface TokenGrantReport {
	effect: string
	/** The flag spelling of the permission group, or its id when Cloudflare gave no name. */
	flag: string
	/** Cloudflare's name for the group, when it gave one. */
	name?: string
	id: string
	resources: string[]
}

/** A token's permissions and limits, as `--show --format json` returns them. */
export interface TokenReport {
	id: string
	name: string
	status?: string
	expiresOn: string | null
	notBefore: string | null
	lastUsedOn: string | null
	allowedIps: string[]
	deniedIps: string[]
	grants: TokenGrantReport[]
}

/**
 * @description Gather a token's permissions and limits into plain data.
 *
 * @param token - the token as `GET /accounts/{id}/tokens/{token_id}` returned it.
 * @returns the report: one grant per permission group per policy, with that policy's
 *   resources; instants in RFC 3339, `null` when absent.
 */
export function buildTokenReport(token: AccountOwnedAPIToken): TokenReport {
	const grants: TokenGrantReport[] = []
	for (const policy of token.policies ?? []) {
		const resources = describeTokenResources(policy.resources ?? {})
		for (const group of policy.permissionGroups ?? []) {
			grants.push({
				effect: policy.effect ?? 'allow',
				flag: group.name ? permissionFlagName(group.name) : group.id,
				...(group.name ? { name: group.name } : {}),
				id: group.id,
				resources
			})
		}
	}

	return {
		id: token.id,
		name: token.name,
		...(token.status ? { status: token.status } : {}),
		expiresOn: token.expiresOn ? formatTokenInstant(token.expiresOn) : null,
		notBefore: token.notBefore ? formatTokenInstant(token.notBefore) : null,
		lastUsedOn: token.lastUsedOn ? formatTokenInstant(token.lastUsedOn) : null,
		allowedIps: token.condition?.requestIpIn ?? [],
		deniedIps: token.condition?.requestIpNotIn ?? [],
		grants: grants.sort((left, right) => left.flag.localeCompare(right.flag))
	}
}

/** The client-IP filter as one phrase. */
function describeIpFilter(report: TokenReport): string {
	const parts: string[] = []
	if (report.allowedIps.length > 0) parts.push(`only from ${report.allowedIps.join(', ')}`)
	if (report.deniedIps.length > 0) parts.push(`never from ${report.deniedIps.join(', ')}`)
	return parts.length > 0 ? parts.join('; ') : 'any address'
}

/**
 * @description Render one token's report for a terminal.
 *
 * @param report - from {@link buildTokenReport}.
 * @param theme - colour on or off.
 * @returns the lines: a heading, the limits, then one row per grant.
 */
export function renderTokenReport(report: TokenReport, theme: CliTheme): string[] {
	const heading = `${green(report.name, theme)} ${dim(`(id ${report.id.slice(0, 12)}, ${report.status ?? 'status unknown'})`, theme)}`
	const label = (text: string) => dim(text.padEnd(12), theme)
	const columns: CliTableColumn<TokenGrantReport>[] = [
		{ label: 'Flag', value: (grant) => grant.flag, width: 34 },
		{ label: 'Cloudflare name', value: (grant) => grant.name ?? '—', width: 34 },
		{
			label: 'On',
			value: (grant) =>
				grant.effect === 'allow'
					? grant.resources.join(', ')
					: `${grant.effect}: ${grant.resources.join(', ')}`
		}
	]

	return [
		heading,
		`  ${label('Expires')}${report.expiresOn ?? 'never'}`,
		...(report.notBefore ? [`  ${label('Not before')}${report.notBefore}`] : []),
		`  ${label('Client IP')}${describeIpFilter(report)}`,
		`  ${label('Last used')}${report.lastUsedOn ?? 'never'}`,
		...(report.grants.length > 0
			? renderTable(report.grants, columns, theme).map((line) => `  ${line}`)
			: [`  ${dim('No permissions.', theme)}`])
	]
}

/** One permission group as `--list-flags` shows it. */
export interface FlagCatalogEntry {
	flag: string
	name: string
	id: string
	appliesTo: string
	selectable: boolean
}

/**
 * @description List every permission group Cloudflare offers the account, by flag.
 *
 * @param groups - from `GET /accounts/{id}/tokens/permission_groups`.
 * @returns one entry per group, sorted by flag, then by what it applies to.
 */
export function buildFlagCatalog(groups: AccountTokenPermissionGroup[]): FlagCatalogEntry[] {
	return groups
		.map((group) => ({
			flag: permissionFlagName(group.name),
			name: group.name,
			id: group.id,
			appliesTo: describePermissionScopes(group),
			selectable: group.is_selectable !== false
		}))
		.sort(
			(left, right) =>
				left.flag.localeCompare(right.flag) || left.appliesTo.localeCompare(right.appliesTo)
		)
}

/**
 * @description Render the flag catalogue for a terminal.
 *
 * @param entries - from {@link buildFlagCatalog}.
 * @param theme - colour on or off.
 * @returns a table: flag, Cloudflare name, what it applies to (marked when the bootstrap
 *   token may not grant it).
 */
export function renderFlagCatalog(entries: FlagCatalogEntry[], theme: CliTheme): string[] {
	return renderTable(
		entries,
		[
			{ label: 'Flag', value: (entry) => entry.flag, width: 44 },
			{ label: 'Cloudflare name', value: (entry) => entry.name, width: 44 },
			{
				label: 'Applies to',
				value: (entry) =>
					entry.selectable ? entry.appliesTo : `${entry.appliesTo} ${dim('(not grantable)', theme)}`
			}
		],
		theme
	)
}

/** One planned grant, as the `--new` summary prints it. */
export interface PlannedGrant {
	flag: string
	name: string
	on: string
}

/**
 * @description Describe where a planned token's groups go, for the summary printed before
 * (or, with `--dry-run`, instead of) making it.
 *
 * @param placed - each group and its placement, from the policy builder.
 * @param placementLabels - what each placement reaches, as a phrase.
 * @returns one entry per group: flag, Cloudflare name, and what it reaches.
 */
export function describePlannedGrants(
	placed: PlacedPermissionGroup[],
	placementLabels: Record<PlacedPermissionGroup['placement'], string>
): PlannedGrant[] {
	return placed.map(({ group, placement }) => ({
		flag: permissionFlagName(group.name),
		name: group.name,
		on: placementLabels[placement]
	}))
}

/**
 * @description Render planned grants for a terminal.
 *
 * @param grants - from {@link describePlannedGrants}.
 * @param theme - colour on or off.
 * @returns a table: flag, Cloudflare name, what it reaches.
 */
export function renderPlannedGrants(grants: PlannedGrant[], theme: CliTheme): string[] {
	return renderTable(
		grants,
		[
			{ label: 'Flag', value: (grant) => grant.flag, width: 34 },
			{ label: 'Cloudflare name', value: (grant) => grant.name, width: 34 },
			{ label: 'On', value: (grant) => grant.on }
		],
		theme
	)
}
