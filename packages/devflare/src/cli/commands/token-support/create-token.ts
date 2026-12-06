import { listWorkerScriptTags } from '../../../cloudflare/account-workers'
import { CloudflareAPIError } from '../../../cloudflare/api'
import { formatTokenInstant, type TokenCreatePolicy } from '../../../cloudflare/token-permissions'
import {
	buildCreateTokenPoliciesFromPermissionGroups,
	createAccountOwnedAPIToken,
	listAccountTokenPermissionGroups,
	selectAllReusablePermissionGroups,
	selectDevflarePermissionGroups
} from '../../../cloudflare/tokens'
import type { AccountOwnedAPIToken, AccountTokenPermissionGroup } from '../../../cloudflare/types'
import { findZoneByName } from '../../../cloudflare/zone-resources'
import type { CliResult } from '../../index'
import { dim, logLine } from '../../ui'
import {
	apiOptions,
	logOperationHeader,
	resolveTokenName,
	type TokenCommandContext
} from './context'
import { planScopedToken, type ScopedTokenLookups, type ScopedTokenOptions } from './scoped-request'
import { describePlannedGrants, type PlannedGrant, renderPlannedGrants } from './token-report'
import { verifyCreatedToken } from './verify-created'

/*
	──────────────────────────────────────────────────────────────────────────────
	                          devflare tokens --new
	──────────────────────────────────────────────────────────────────────────────
	Plan → (dry run, or) create → read back → report. Without any narrowing
	option the request is byte-for-byte the one devflare always sent: the fixed
	wide set, placed by `createAccountOwnedAPIToken` itself.
*/

/** What `--new` will send, decided before anything is created. */
interface TokenPlan {
	/** True when `--flags`, `--expires` or an IP filter narrows the token; it is then read back. */
	narrowed: boolean
	/** Policies sent explicitly; absent for an un-narrowed fixed-set token. */
	policies?: TokenCreatePolicy[]
	/** The chosen permissions, for the summary; absent for the fixed set. */
	plannedGrants?: PlannedGrant[]
	/** The fixed set's groups; absent when `--flags` chose them. */
	fixedSetGroups?: AccountTokenPermissionGroup[]
	/** The Edit/Write fallbacks used, as `typed → used`. */
	aliases: string[]
}

/** The request's optional limits, spread into the create call and the read-back alike. */
function limitsOf(scoped: ScopedTokenOptions) {
	return {
		...(scoped.expiresOn ? { expiresOn: scoped.expiresOn } : {}),
		...(scoped.condition ? { condition: scoped.condition } : {})
	}
}

/**
 * Lookups for zone ids and script tags by name, through the bootstrap token. A refusal is
 * re-thrown with what to pass instead, because a bootstrap token often holds only token
 * management and cannot read zones or Workers.
 */
function createScopedTokenLookups(context: TokenCommandContext): ScopedTokenLookups {
	const withHint = async <T>(lookup: () => Promise<T>, what: string, need: string): Promise<T> => {
		try {
			return await lookup()
		} catch (error) {
			if (error instanceof CloudflareAPIError) {
				throw new Error(
					`Could not look up ${what}: ${error.message}. The bootstrap token needs ${need} to look names up; pass the id instead.`,
					{ cause: error }
				)
			}
			throw error
		}
	}

	return {
		findZoneId: (name) =>
			withHint(
				async () => (await findZoneByName(name, context.accountId, apiOptions(context)))?.id,
				`zone ${name}`,
				'Zone Read'
			),
		listWorkerTags: () =>
			withHint(
				() => listWorkerScriptTags(context.accountId, apiOptions(context)),
				'Workers',
				'Workers Scripts Read'
			)
	}
}

/** Decide the policies: the `--flags` named, or the fixed set (all of it with `--all-flags`). */
async function planManagedToken(
	context: TokenCommandContext,
	permissionGroups: AccountTokenPermissionGroup[],
	includeAllFlags: boolean,
	scoped: ScopedTokenOptions
): Promise<TokenPlan> {
	const narrowed =
		scoped.flags !== undefined || scoped.expiresOn !== undefined || scoped.condition !== undefined

	if (scoped.flags) {
		const plan = await planScopedToken(
			context.accountId,
			permissionGroups,
			{ ...scoped, flags: scoped.flags },
			createScopedTokenLookups(context)
		)
		return {
			narrowed,
			policies: plan.policies,
			plannedGrants: describePlannedGrants(plan.placed, plan.placementLabels),
			aliases: plan.aliases
		}
	}

	const fixedSetGroups = includeAllFlags
		? selectAllReusablePermissionGroups(permissionGroups)
		: selectDevflarePermissionGroups(permissionGroups)
	return {
		narrowed,
		fixedSetGroups,
		aliases: [],
		// Only a narrowed or dry-run fixed-set token sends its policies explicitly; a plain one
		// keeps the request devflare has always sent.
		...(narrowed || scoped.dryRun
			? {
					policies: buildCreateTokenPoliciesFromPermissionGroups(context.accountId, fixedSetGroups)
				}
			: {})
	}
}

/** Print the plan: Edit/Write fallbacks, the chosen permissions, and the limits. */
function logPlan(context: TokenCommandContext, plan: TokenPlan, scoped: ScopedTokenOptions): void {
	const { logger, theme } = context
	for (const alias of plan.aliases) {
		logLine(
			logger,
			dim(`Matched ${alias} (Cloudflare's API name for the dashboard's Edit).`, theme)
		)
	}

	if (plan.plannedGrants) {
		logLine(logger, dim('Permissions:', theme))
		for (const line of renderPlannedGrants(plan.plannedGrants, theme)) {
			logLine(logger, `  ${line}`)
		}
	}

	if (!plan.narrowed) {
		return
	}

	const ipIn = scoped.condition?.request_ip.in
	const ipNotIn = scoped.condition?.request_ip.not_in
	const ipFilter = [
		ipIn ? `only from ${ipIn.join(', ')}` : '',
		ipNotIn ? `never from ${ipNotIn.join(', ')}` : ''
	]
		.filter(Boolean)
		.join('; ')
	logLine(
		logger,
		`${dim('Expires:', theme)} ${scoped.expiresOn ? formatTokenInstant(scoped.expiresOn) : 'never'}`
	)
	logLine(logger, `${dim('Client IP:', theme)} ${ipFilter || 'any address'}`)
}

/** `--dry-run`: print the create request, which holds no secret, and create nothing. */
function printDryRun(
	context: TokenCommandContext,
	tokenName: string,
	plan: TokenPlan,
	scoped: ScopedTokenOptions
): CliResult {
	const body = JSON.stringify(
		{
			name: tokenName,
			policies: plan.policies,
			...(scoped.expiresOn ? { expires_on: formatTokenInstant(scoped.expiresOn) } : {}),
			...(scoped.condition ? { condition: scoped.condition } : {})
		},
		null,
		2
	)
	logLine(
		context.logger,
		dim(`Request for POST /accounts/${context.accountId}/tokens:`, context.theme)
	)
	context.logger.log(body)
	return { exitCode: 0, output: body }
}

/**
 * Whether a failed create leaves it unknown if Cloudflare made the token: anything but a 4xx
 * refusal (a 408 timeout included) may have come after Cloudflare acted.
 */
function mayHaveCreated(error: unknown): boolean {
	if (!(error instanceof CloudflareAPIError)) {
		return true
	}
	return error.code < 400 || error.code >= 500 || error.code === 408
}

/**
 * Send the create request the plan describes. It is not retried after a failure that may come
 * after Cloudflare acted (`retry: 'rate-limit-only'` in `createAccountOwnedAPIToken`); such a
 * failure is re-thrown with how to check whether the token exists.
 */
async function createPlannedToken(
	context: TokenCommandContext,
	tokenName: string,
	plan: TokenPlan,
	scoped: ScopedTokenOptions
): Promise<AccountOwnedAPIToken> {
	try {
		return plan.policies
			? await createAccountOwnedAPIToken(
					context.accountId,
					{ name: tokenName, policies: plan.policies, ...limitsOf(scoped) },
					apiOptions(context)
				)
			: await createAccountOwnedAPIToken(
					context.accountId,
					{ name: tokenName, permissionGroups: plan.fixedSetGroups ?? [] },
					apiOptions(context)
				)
	} catch (error) {
		if (!mayHaveCreated(error)) {
			throw error
		}
		const reason = error instanceof Error ? error.message : String(error)
		throw new Error(
			`Creating ${tokenName} failed in a way that does not say whether Cloudflare made it (${reason}). devflare did not retry, so at most one token exists: run devflare tokens --show ${tokenName} to check, and --delete it if it is there, before trying again.`,
			{ cause: error }
		)
	}
}

/**
 * Read a narrowed token back; when it differs, report the differences and return the failure
 * (the token is deleted again, or its id is named for deleting by hand). `undefined` when it
 * matches.
 */
async function verifyOrDiscard(
	context: TokenCommandContext,
	tokenName: string,
	createdToken: AccountOwnedAPIToken,
	policies: TokenCreatePolicy[],
	scoped: ScopedTokenOptions
): Promise<CliResult | undefined> {
	const verdict = await verifyCreatedToken(
		context.accountId,
		createdToken.id,
		{ policies, ...limitsOf(scoped) },
		apiOptions(context)
	)
	if (verdict.kind === 'matches') {
		return undefined
	}

	context.logger.error(
		verdict.deleted
			? `Cloudflare stored ${tokenName} differently from the request, so devflare deleted it again and shows no secret:`
			: `Cloudflare stored ${tokenName} differently from the request, and devflare could not delete it (${verdict.deleteError}). Delete token ${createdToken.id} in the dashboard (Manage Account → Account API Tokens). No secret is shown. Differences:`
	)
	for (const difference of verdict.differences) {
		logLine(context.logger, `  ${difference}`)
	}
	return { exitCode: 1 }
}

/** Print the created token's summary and its secret, which Cloudflare returns only once. */
function reportCreatedToken(
	context: TokenCommandContext,
	createdToken: AccountOwnedAPIToken & { value: string },
	tokenName: string,
	plan: TokenPlan,
	includeAllFlags: boolean,
	availableGroupCount: number
): CliResult {
	const { logger, theme } = context
	logger.success(`Created ${createdToken.name || tokenName}`)

	if (plan.fixedSetGroups) {
		logLine(
			logger,
			`${dim('Permission groups:', theme)} ${plan.fixedSetGroups.length} ${includeAllFlags ? 'reusable account/zone-scoped' : 'Devflare-relevant account/zone-scoped'} selected from ${availableGroupCount} available`
		)
	}
	if (includeAllFlags) {
		logLine(
			logger,
			dim(
				'Account-owned Devflare tokens include account resources plus all zones in the account; user-scoped groups are skipped automatically.',
				theme
			)
		)
		logLine(
			logger,
			dim(
				'Account API Tokens permissions are still excluded because Cloudflare does not allow sub-tokens to manage other tokens.',
				theme
			)
		)
	}
	if (plan.narrowed) {
		logLine(logger, dim('Read back from Cloudflare: it stored exactly what was asked for.', theme))
	}

	logger.warn('Cloudflare only returns the token secret once. Store it safely now.')
	logger.log(createdToken.value)
	return { exitCode: 0, output: createdToken.value }
}

/**
 * @description Make a Devflare-managed token: the fixed wide set, every reusable group with
 * `--all-flags`, or exactly the `--flags` named; with an expiry and IP filter when given.
 *
 * A narrowed token is read back and deleted again when Cloudflare stored something other than
 * what was asked for. `--dry-run` stops before creating and prints the request.
 *
 * @param context - the operation's context.
 * @param requestedName - the name from `--new`, or undefined to ask for one.
 * @param includeAllFlags - `--all-flags`.
 * @param scoped - the checked scoping options.
 * @returns exit code 0 with the secret (or the dry-run request) as output, or 1.
 */
export async function createManagedToken(
	context: TokenCommandContext,
	requestedName: string | undefined,
	includeAllFlags: boolean,
	scoped: ScopedTokenOptions
): Promise<CliResult> {
	const tokenName = await resolveTokenName(requestedName, context, 'Enter a Devflare token name:')
	if (!tokenName) {
		return { exitCode: 0 }
	}

	logOperationHeader(
		context,
		scoped.dryRun
			? 'Planning an account-owned Devflare token (dry run, nothing is created)…'
			: 'Creating an account-owned Devflare token…',
		tokenName
	)

	const permissionGroups = await listAccountTokenPermissionGroups(
		context.accountId,
		apiOptions(context)
	)
	if (permissionGroups.length === 0) {
		context.logger.error(
			'Cloudflare returned zero account token permission groups for this account.'
		)
		return { exitCode: 1 }
	}

	const plan = await planManagedToken(context, permissionGroups, includeAllFlags, scoped)
	logPlan(context, plan, scoped)

	if (scoped.dryRun) {
		return printDryRun(context, tokenName, plan, scoped)
	}

	const createdToken = await createPlannedToken(context, tokenName, plan, scoped)

	if (plan.narrowed && plan.policies) {
		const failure = await verifyOrDiscard(context, tokenName, createdToken, plan.policies, scoped)
		if (failure) {
			return failure
		}
	}

	const { value } = createdToken
	if (!value) {
		context.logger.error('Cloudflare created the token but did not return a token value.')
		return { exitCode: 1 }
	}

	return reportCreatedToken(
		context,
		{ ...createdToken, value },
		tokenName,
		plan,
		includeAllFlags,
		permissionGroups.length
	)
}
