import {
	getAccountOwnedAPIToken,
	listAccountOwnedAPITokens,
	listAccountTokenPermissionGroups,
	normalizeDevflareTokenName
} from '../../../cloudflare/tokens'
import type { CliResult } from '../../index'
import { dim, logLine } from '../../ui'
import { apiOptions, logOperationHeader, sortTokens, type TokenCommandContext } from './context'
import {
	buildFlagCatalog,
	buildTokenReport,
	renderFlagCatalog,
	renderTokenReport,
	type TokenReport
} from './token-report'

/*
	──────────────────────────────────────────────────────────────────────────────
	              devflare tokens --show and devflare tokens --list-flags
	──────────────────────────────────────────────────────────────────────────────
	Read-only. `--show` prints what tokens may ACTUALLY do, read back from
	Cloudflare, so a person can check each token against the list it is
	documented with. `--list-flags` prints the flags `--flags` accepts.
*/

/**
 * @description Print what tokens may actually do: each permission group on each resource, the
 * expiry and the client-IP filter, read from Cloudflare.
 *
 * With a name, shows the tokens named exactly that, or `devflare-<name>`, or whose id it is;
 * without one, every token on the account, Devflare-managed or not.
 *
 * @param context - the operation's context; `format` picks a table or JSON.
 * @param requestedName - a token name or id, or undefined for every token.
 * @returns exit code 0 with the JSON (or the token names) as output; 1 when nothing matched.
 */
export async function showTokens(
	context: TokenCommandContext,
	requestedName: string | undefined
): Promise<CliResult> {
	const { logger, theme } = context
	if (context.format === 'pretty') {
		logOperationHeader(
			context,
			requestedName
				? `Showing the permissions of ${requestedName}…`
				: 'Showing the permissions of every account-owned token…'
		)
	}

	const accountTokens = await listAccountOwnedAPITokens(context.accountId, apiOptions(context))
	const managedName = requestedName ? normalizeDevflareTokenName(requestedName) : undefined
	const selected = sortTokens(
		requestedName
			? accountTokens.filter(
					(token) =>
						token.name === requestedName || token.name === managedName || token.id === requestedName
				)
			: accountTokens
	)

	if (selected.length === 0) {
		logger.error(
			requestedName
				? `No token named ${requestedName} or ${managedName} was found.`
				: 'This account has no account-owned tokens.'
		)
		return { exitCode: 1 }
	}

	const reports: TokenReport[] = []
	for (const token of selected) {
		const detail = await getAccountOwnedAPIToken(context.accountId, token.id, apiOptions(context))
		reports.push(buildTokenReport(detail))
	}

	if (context.format === 'json') {
		const json = JSON.stringify(reports, null, 2)
		logger.log(json)
		return { exitCode: 0, output: json }
	}

	for (const report of reports) {
		logLine(logger)
		for (const line of renderTokenReport(report, theme)) {
			logLine(logger, line)
		}
	}
	logLine(logger)

	return { exitCode: 0, output: reports.map((report) => report.name).join('\n') }
}

/**
 * @description Print every permission group Cloudflare offers the account, by the flag that
 * names it, and what it applies to.
 *
 * @param context - the operation's context; `format` picks a table or JSON.
 * @returns exit code 0 with the JSON (or one flag per line) as output.
 */
export async function listPermissionFlags(context: TokenCommandContext): Promise<CliResult> {
	const { logger, theme } = context
	if (context.format === 'pretty') {
		logOperationHeader(context, 'Listing the permission flags this account offers…')
	}

	const permissionGroups = await listAccountTokenPermissionGroups(
		context.accountId,
		apiOptions(context)
	)
	const catalog = buildFlagCatalog(permissionGroups)

	if (context.format === 'json') {
		const json = JSON.stringify(catalog, null, 2)
		logger.log(json)
		return { exitCode: 0, output: json }
	}

	for (const line of renderFlagCatalog(catalog, theme)) {
		logLine(logger, line)
	}
	logLine(
		logger,
		dim(
			'Pass flags to --new with --flags, e.g. --flags D1_READ,WORKERS_SCRIPTS_READ. A flag ending in _EDIT also matches the _WRITE group.',
			theme
		)
	)

	return { exitCode: 0, output: catalog.map((entry) => entry.flag).join('\n') }
}
