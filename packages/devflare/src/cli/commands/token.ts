import type { ConsolaInstance } from 'consola'
import { getPrimaryAccount } from '../../cloudflare/account'
import { AuthenticationError, CloudflareAPIError } from '../../cloudflare/api'
import { getWorkspaceAccountId } from '../../cloudflare/preferences'
import { looksLikeSecret, quoteForMessage } from '../../cloudflare/token-permissions'
import {
	deleteAccountOwnedAPIToken,
	filterDevflareManagedTokens,
	listAccountOwnedAPITokens,
	rollAccountOwnedAPITokenValue,
	stripDevflareTokenNamePrefix
} from '../../cloudflare/tokens'
import type { AccountOwnedAPIToken } from '../../cloudflare/types'
import type { CliOptions, CliResult, ParsedArgs } from '../index'
import { createCliTheme, dim, logLine, logTable } from '../ui'
import {
	ARGUMENT_TOKEN_WARNING,
	processTokenCommandIO,
	readBootstrapToken,
	type TokenCommandIO
} from './token-support/bootstrap-token'
import {
	apiOptions,
	formatTokenTimestamp,
	logOperationHeader,
	resolveTokenName,
	sortTokens,
	type TokenCommandContext
} from './token-support/context'
import { createManagedToken } from './token-support/create-token'
import { listPermissionFlags, showTokens } from './token-support/inspect-tokens'
import {
	NEW_ONLY_OPTIONS,
	readScopedTokenOptions,
	type ScopedTokenOptions
} from './token-support/scoped-request'

const TOKENS_USAGE =
	'devflare tokens [<bootstrap-token> | --token-stdin] (--list | --new [token-name] | --show [token-name] | --list-flags | --roll [token-name] | --delete [token-name] | --delete-all) [--account <id>]'
const TOKEN_OPERATION_SUMMARY_LINES = [
	'--list             List Devflare-managed account-owned tokens',
	'--new [name]       Create a Devflare-managed account-owned token',
	"--show [name]      Print a token's permissions, resources, expiry and IP filter (every token without a name)",
	'--list-flags       List every permission flag this account offers',
	'--roll [name]      Roll a Devflare-managed account-owned token secret',
	'--delete [name]    Delete a Devflare-managed account-owned token',
	'--delete-all       Delete every Devflare-managed account-owned token'
] as const
const NEW_OPTION_SUMMARY_LINES = [
	'--flags <list>     Grant exactly these permissions, e.g. D1_READ,WORKERS_SCRIPTS_WRITE',
	"--zones <list>     The zones zone-scoped flags reach: names or ids, or '*' for every zone",
	'--workers <list>   The Workers single-Worker flags reach: names or script tags',
	'--expires <when>   When the token stops working: 30d, 12h, 2027-01-31 or a timestamp',
	'--allow-ip <list>  Accept the token only from these addresses or CIDR ranges',
	'--deny-ip <list>   Refuse the token from these addresses or CIDR ranges',
	'--dry-run          Print the request instead of creating the token',
	'--all-flags        Without --flags, include every reusable account/zone-scoped permission group'
] as const
const NO_OPERATION_MESSAGE =
	'Choose one token operation: --list, --new, --show, --list-flags, --roll, --delete, or --delete-all.'

type TokenOperation =
	| { kind: 'list' }
	| { kind: 'list-flags' }
	| { kind: 'new'; requestedName?: string }
	| { kind: 'show'; requestedName?: string }
	| { kind: 'roll'; requestedName?: string }
	| { kind: 'delete'; requestedName?: string }
	| { kind: 'delete-all' }

interface NamedManagedTokenSelection {
	tokenName: string
	matchingTokens: AccountOwnedAPIToken[]
}

function getTrimmedStringOption(options: ParsedArgs['options'], key: string): string | undefined {
	const value = options[key]
	if (typeof value !== 'string') {
		return undefined
	}

	const trimmedValue = value.trim()
	return trimmedValue || undefined
}

function logUsage(logger: ConsolaInstance, theme: ReturnType<typeof createCliTheme>): void {
	logLine(logger)
	logLine(logger, `${dim('Usage:', theme)} ${TOKENS_USAGE}`)
	logLine(logger, dim('Operations:', theme))
	for (const line of TOKEN_OPERATION_SUMMARY_LINES) {
		logLine(logger, `  ${line}`)
	}
	logLine(logger, dim('With --new:', theme))
	for (const line of NEW_OPTION_SUMMARY_LINES) {
		logLine(logger, `  ${line}`)
	}
	logLine(logger, dim('Token names are normalized to the devflare- prefix automatically.', theme))
	logLine(
		logger,
		dim(
			'Leave out the bootstrap token to be asked for it without echo; it needs Cloudflare API token management permissions.',
			theme
		)
	)
	logLine(logger)
}

/** An option's value as an optional name: a string when given, undefined when bare. */
function optionalName(value: string | boolean | undefined): string | undefined {
	return typeof value === 'string' ? value.trim() || undefined : undefined
}

/** The operations the command line names, in a fixed order. */
function requestedOperationKinds(options: ParsedArgs['options']): Array<TokenOperation['kind']> {
	return [
		options.new !== undefined ? 'new' : null,
		options.show !== undefined ? 'show' : null,
		options.roll !== undefined ? 'roll' : null,
		options.delete !== undefined ? 'delete' : null,
		options.list === true ? 'list' : null,
		options['list-flags'] === true ? 'list-flags' : null,
		options['delete-all'] === true ? 'delete-all' : null
	].filter((kind): kind is TokenOperation['kind'] => kind !== null)
}

/** Options that take no value; the parser hands them the next word anyway when it is not a flag. */
const BOOLEAN_OPTIONS = ['list', 'list-flags', 'delete-all', 'all-flags', 'dry-run', 'token-stdin']
/** Options whose value is a comma-separated list, which a missing comma leaves a word behind. */
const LIST_OPTIONS = ['flags', 'zones', 'workers', 'allow-ip', 'deny-ip']
/** A word shaped like a list item, never like a token: a flag, a zone name, an address. */
const LIST_ITEM_SHAPE = /^(?:[A-Z0-9]+(?:_[A-Z0-9]+)+|[a-z0-9]+(?:_[a-z0-9]+)+)$|[.:/]/

/**
 * A word on the command line that is in the wrong place, as a sentence; undefined when there
 * is none. Never quotes a word that could be the bootstrap token.
 */
function findMisplacedArgument(parsed: ParsedArgs): string | undefined {
	const { options } = parsed

	const swallowed = BOOLEAN_OPTIONS.find((key) => typeof options[key] === 'string')
	if (swallowed) {
		return `--${swallowed} takes no value, so the word after it was read as one. Move it, or leave the bootstrap token out to be asked for it.`
	}

	const unexpectedArguments = parsed.args.slice(1)
	if (unexpectedArguments.length > 0) {
		return `${unexpectedArguments.length} unexpected argument(s): ${unexpectedArguments.map(quoteForMessage).join(', ')}. Separate list items with commas (--flags D1_READ,D1_WRITE), and give the bootstrap token at most once.`
	}

	// Without a positional token, a list item a missing comma left behind would be read as the
	// bootstrap token and sent to Cloudflare; refuse a first argument shaped like one.
	const first = parsed.args[0]
	const listGiven = LIST_OPTIONS.some((key) => options[key] !== undefined)
	if (first && listGiven && LIST_ITEM_SHAPE.test(first)) {
		return `Unexpected argument "${first}": it looks like a list item, not a bootstrap token. Separate list items with commas (--flags D1_READ,D1_WRITE).`
	}

	return undefined
}

/**
 * The first option that cannot go with the chosen operation, as a sentence; undefined when
 * every option fits.
 */
function findMisplacedOption(
	parsed: ParsedArgs,
	operations: Array<TokenOperation['kind']>
): string | undefined {
	const { options } = parsed
	const misplacedArgument = findMisplacedArgument(parsed)
	if (misplacedArgument) {
		return misplacedArgument
	}

	if (options['all-flags'] && !operations.includes('new')) {
		return '--all-flags can only be used together with --new.'
	}

	const misplacedNewOption = NEW_ONLY_OPTIONS.find(
		(key) => options[key] !== undefined && !operations.includes('new')
	)
	if (misplacedNewOption) {
		return `--${misplacedNewOption} can only be used together with --new.`
	}

	const takesFormat = operations.includes('show') || operations.includes('list-flags')
	if (options.format !== undefined && !takesFormat) {
		return '--format can only be used together with --show or --list-flags.'
	}
	if (options.format !== undefined && options.format !== 'pretty' && options.format !== 'json') {
		return '--format must be "pretty" or "json".'
	}

	return undefined
}

/**
 * Why a chosen operation's token name cannot be used, as a sentence; undefined when it can.
 * Refuses a name shaped like a token (a bootstrap token typed after `--new` would otherwise be
 * printed and stored as a name), and a missing name when standard input holds the bootstrap
 * token, so nothing is read before the refusal.
 */
function findUnusableName(operation: TokenOperation, parsed: ParsedArgs): string | undefined {
	if (!('requestedName' in operation)) {
		return undefined
	}

	if (operation.requestedName && looksLikeSecret(operation.requestedName)) {
		return `The name after --${operation.kind} looks like an API token, so it is not used or shown. Give a short name, and leave the bootstrap token out to be asked for it.`
	}

	const needsName = operation.kind !== 'show'
	if (needsName && !operation.requestedName && parsed.options['token-stdin'] === true) {
		return `Name the token, e.g. --${operation.kind} preview: standard input holds the bootstrap token, so devflare cannot ask for the name.`
	}

	return undefined
}

/**
 * @description Decide which operation the command line asks for, and refuse a combination that
 * cannot mean what was typed.
 *
 * @param parsed - the parsed command line.
 * @returns the operation, or a sentence saying what is wrong ({@link NO_OPERATION_MESSAGE} when
 *   nothing was asked, which prints the usage without an error).
 */
function resolveTokenOperation(parsed: ParsedArgs): TokenOperation | string {
	const { options } = parsed
	const operations = requestedOperationKinds(options)

	const misplaced = findMisplacedOption(parsed, operations)
	if (misplaced) {
		return misplaced
	}

	if (operations.length === 0) {
		return NO_OPERATION_MESSAGE
	}

	if (operations.length > 1) {
		return 'Choose only one token operation at a time.'
	}

	const operation = toOperation(operations[0], options)
	return findUnusableName(operation, parsed) ?? operation
}

/** The operation of a kind, with its token name from the command line when it takes one. */
function toOperation(kind: TokenOperation['kind'], options: ParsedArgs['options']): TokenOperation {
	switch (kind) {
		case 'new':
		case 'show':
		case 'roll':
		case 'delete':
			return { kind, requestedName: optionalName(options[kind]) }
		case 'list':
		case 'list-flags':
		case 'delete-all':
			return { kind }
	}
}

function formatManagedTokenDisplayName(name: string): string {
	return stripDevflareTokenNamePrefix(name)
}

async function resolveNamedManagedTokens(
	context: TokenCommandContext,
	requestedName: string | undefined,
	options: {
		promptMessage: string
		actionLabel: string
		multipleMatchMessage: string
	}
): Promise<CliResult | NamedManagedTokenSelection> {
	const { logger, theme } = context
	const tokenName = await resolveTokenName(requestedName, context, options.promptMessage)
	if (!tokenName) {
		return { exitCode: 0 }
	}

	logOperationHeader(
		context,
		`${options.actionLabel} a Devflare-managed account-owned token…`,
		tokenName
	)

	const accountTokens = await listAccountOwnedAPITokens(context.accountId, apiOptions(context))
	const matchingTokens = filterDevflareManagedTokens(accountTokens).filter(
		(token) => token.name === tokenName
	)

	if (matchingTokens.length === 0) {
		logger.error(`No Devflare-managed token named ${tokenName} was found.`)
		return { exitCode: 1 }
	}

	if (matchingTokens.length > 1) {
		logLine(
			logger,
			dim(
				`Found ${matchingTokens.length} tokens with that name. ${options.multipleMatchMessage}.`,
				theme
			)
		)
	}

	return {
		tokenName,
		matchingTokens
	}
}

async function resolveRequestedAccountId(
	requestedAccountId: string | undefined,
	bootstrapToken: string
): Promise<{ accountId: string; source: string }> {
	if (requestedAccountId) {
		return { accountId: requestedAccountId, source: 'flag' }
	}

	const workspaceAccountId = getWorkspaceAccountId()
	if (workspaceAccountId) {
		return {
			accountId: workspaceAccountId,
			source: 'workspace'
		}
	}

	const primaryAccount = await getPrimaryAccount(apiOptions({ bootstrapToken }))
	if (!primaryAccount) {
		throw new Error('No Cloudflare accounts found for this bootstrap token')
	}

	return {
		accountId: primaryAccount.id,
		source: 'primary'
	}
}

async function listManagedTokens(context: TokenCommandContext): Promise<CliResult> {
	const { logger, theme } = context
	logOperationHeader(context, 'Listing Devflare-managed account-owned tokens…')

	const accountTokens = await listAccountOwnedAPITokens(context.accountId, apiOptions(context))
	const managedTokens = sortTokens(filterDevflareManagedTokens(accountTokens))

	if (managedTokens.length === 0) {
		logLine(logger, dim('No Devflare-managed account-owned tokens found for this account.', theme))
		return { exitCode: 0, output: '' }
	}

	logTable(logger, {
		title: 'Devflare-managed tokens',
		rows: managedTokens,
		columns: [
			{
				label: 'Name',
				value: (token) => formatManagedTokenDisplayName(token.name),
				width: 46
			},
			{
				label: 'Status',
				value: (token) => token.status ?? 'unknown',
				width: 10
			},
			{
				label: 'Token ID',
				value: (token) => token.id.slice(0, 12),
				width: 12
			},
			{
				label: 'Modified',
				value: (token) => formatTokenTimestamp(token.modifiedOn)
			}
		],
		theme
	})

	const untouchedTokenCount = accountTokens.length - managedTokens.length
	if (untouchedTokenCount > 0) {
		logLine(
			logger,
			dim(`Left ${untouchedTokenCount} non-Devflare token(s) out of this list.`, theme)
		)
	}

	return {
		exitCode: 0,
		output: managedTokens.map((token) => formatManagedTokenDisplayName(token.name)).join('\n')
	}
}

async function rollManagedTokensByName(
	context: TokenCommandContext,
	requestedName: string | undefined
): Promise<CliResult> {
	const { logger, theme } = context
	const selectedTokens = await resolveNamedManagedTokens(context, requestedName, {
		promptMessage: 'Enter the Devflare token name to roll:',
		actionLabel: 'Rolling',
		multipleMatchMessage: 'Rolling all exact matches'
	})
	if ('exitCode' in selectedTokens) {
		return selectedTokens
	}

	const { tokenName, matchingTokens } = selectedTokens
	const rolledValues: string[] = []
	for (const token of matchingTokens) {
		const rolledValue = await rollAccountOwnedAPITokenValue(
			context.accountId,
			token.id,
			apiOptions(context)
		)
		rolledValues.push(rolledValue)
	}

	logger.success(`Rolled ${matchingTokens.length} Devflare-managed token(s) named ${tokenName}`)
	logger.warn('Cloudflare only returns the new token secret once. Store it safely now.')
	if (rolledValues.length === 1) {
		logger.log(rolledValues[0])
	} else {
		for (const [index, value] of rolledValues.entries()) {
			logLine(logger, `${dim(`${matchingTokens[index].id.slice(0, 12)}:`, theme)} ${value}`)
		}
	}

	return {
		exitCode: 0,
		output: rolledValues.join('\n')
	}
}

async function deleteManagedTokensByName(
	context: TokenCommandContext,
	requestedName: string | undefined
): Promise<CliResult> {
	const selectedTokens = await resolveNamedManagedTokens(context, requestedName, {
		promptMessage: 'Enter the Devflare token name to delete:',
		actionLabel: 'Deleting',
		multipleMatchMessage: 'Deleting all exact matches'
	})
	if ('exitCode' in selectedTokens) {
		return selectedTokens
	}

	const { tokenName, matchingTokens } = selectedTokens
	for (const token of matchingTokens) {
		await deleteAccountOwnedAPIToken(context.accountId, token.id, apiOptions(context))
	}

	context.logger.success(
		`Deleted ${matchingTokens.length} Devflare-managed token(s) named ${tokenName}`
	)

	return {
		exitCode: 0,
		output: matchingTokens.map((token) => token.id).join('\n')
	}
}

async function deleteAllManagedTokens(context: TokenCommandContext): Promise<CliResult> {
	const { logger, theme } = context
	logOperationHeader(context, 'Deleting all Devflare-managed account-owned tokens…')

	const accountTokens = await listAccountOwnedAPITokens(context.accountId, apiOptions(context))
	const managedTokens = filterDevflareManagedTokens(accountTokens)

	if (managedTokens.length === 0) {
		logger.success('No Devflare-managed tokens were found, so nothing was deleted.')
		return { exitCode: 0 }
	}

	for (const token of managedTokens) {
		await deleteAccountOwnedAPIToken(context.accountId, token.id, apiOptions(context))
	}

	logger.success(`Deleted ${managedTokens.length} Devflare-managed token(s)`)

	const untouchedTokenCount = accountTokens.length - managedTokens.length
	if (untouchedTokenCount > 0) {
		logLine(logger, dim(`Left ${untouchedTokenCount} non-Devflare token(s) untouched.`, theme))
	}

	return {
		exitCode: 0,
		output: managedTokens.map((token) => token.id).join('\n')
	}
}

/** Run the chosen operation in its context; `scoped` holds the checked --new options. */
function runOperation(
	operation: TokenOperation,
	context: TokenCommandContext,
	parsed: ParsedArgs,
	scoped: ScopedTokenOptions
): Promise<CliResult> {
	switch (operation.kind) {
		case 'new':
			return createManagedToken(
				context,
				operation.requestedName,
				parsed.options['all-flags'] === true,
				scoped
			)
		case 'show':
			return showTokens(context, operation.requestedName)
		case 'list-flags':
			return listPermissionFlags(context)
		case 'roll':
			return rollManagedTokensByName(context, operation.requestedName)
		case 'list':
			return listManagedTokens(context)
		case 'delete':
			return deleteManagedTokensByName(context, operation.requestedName)
		case 'delete-all':
			return deleteAllManagedTokens(context)
	}
}

/**
 * @description Run `devflare tokens`.
 *
 * Checks the command line's shape first, so a misplaced or malformed option never costs a
 * prompt for the secret (a flag or zone name Cloudflare does not know is found only later); then
 * reads the bootstrap token (argument, `--token-stdin`, or a hidden prompt), picks the
 * account, and runs the operation.
 *
 * @param parsed - the parsed command line.
 * @param logger - where output goes.
 * @param _options - CLI options (unused).
 * @param io - the streams and clock to read from; the real process by default.
 * @returns the exit code, and the operation's machine-readable output.
 */
export async function runTokenCommand(
	parsed: ParsedArgs,
	logger: ConsolaInstance,
	_options: CliOptions,
	io: TokenCommandIO = processTokenCommandIO()
): Promise<CliResult> {
	const theme = createCliTheme(parsed.options)

	const tokenOperation = resolveTokenOperation(parsed)
	if (typeof tokenOperation === 'string') {
		if (tokenOperation !== NO_OPERATION_MESSAGE) {
			logger.error(tokenOperation)
		}
		logUsage(logger, theme)
		return { exitCode: 1 }
	}

	const requestedAccountId = getTrimmedStringOption(parsed.options, 'account')

	try {
		// Check the --new options' shape before asking for the secret.
		const scoped: ScopedTokenOptions =
			tokenOperation.kind === 'new'
				? readScopedTokenOptions(parsed.options, io.now())
				: { dryRun: false }

		const bootstrap = await readBootstrapToken(parsed, io)
		if (bootstrap.kind === 'cancelled') {
			logLine(logger, dim('Cancelled', theme))
			return { exitCode: 0 }
		}
		if (bootstrap.kind === 'error') {
			logger.error(bootstrap.message)
			return { exitCode: 1 }
		}
		if (bootstrap.source === 'argument') {
			logger.warn(ARGUMENT_TOKEN_WARNING)
		}

		const { accountId, source } = await resolveRequestedAccountId(
			requestedAccountId,
			bootstrap.token
		)
		const context: TokenCommandContext = {
			accountId,
			accountSource: source,
			bootstrapToken: bootstrap.token,
			logger,
			theme,
			canPrompt: bootstrap.source !== 'stdin',
			format: parsed.options.format === 'json' ? 'json' : 'pretty'
		}

		// `return await`, so a failure inside the operation reaches the catch below rather than
		// escaping as an unhandled rejection.
		return await runOperation(tokenOperation, context, parsed, scoped)
	} catch (error) {
		if (error instanceof AuthenticationError) {
			logger.error(error.message)
			return { exitCode: 1 }
		}

		if (error instanceof CloudflareAPIError) {
			logger.error(`API Error: ${error.message}`)
			return { exitCode: 1 }
		}

		if (error instanceof Error) {
			logger.error(error.message)
			return { exitCode: 1 }
		}

		throw error
	}
}
