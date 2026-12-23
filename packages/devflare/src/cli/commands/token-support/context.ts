import type { ConsolaInstance } from 'consola'
import type { APIClientOptions } from '../../../cloudflare/api'
import { normalizeDevflareTokenName } from '../../../cloudflare/tokens'
import type { AccountOwnedAPIToken } from '../../../cloudflare/types'
import { type createCliTheme, dim, green, logLine, whiteDim, yellow } from '../../ui'

/*
	Shared by every `devflare tokens` operation once the account and the bootstrap
	token are known: the context they run in, and the small helpers they all use.
*/

const CLI_API_OPTIONS: APIClientOptions = { timeout: 10000 }

/** How `--show` and `--list-flags` print: a table for people, or JSON for scripts. */
export type OutputFormat = 'pretty' | 'json'

/** What every token operation needs once the account and bootstrap token are known. */
export interface TokenCommandContext {
	accountId: string
	/** Where the account id came from: `flag`, `workspace` or `primary`. */
	accountSource: string
	bootstrapToken: string
	logger: ConsolaInstance
	theme: ReturnType<typeof createCliTheme>
	/** False when standard input held the bootstrap token, so nothing more can be asked. */
	canPrompt: boolean
	format: OutputFormat
}

/** API options carrying the bootstrap token. */
export function apiOptions(context: Pick<TokenCommandContext, 'bootstrapToken'>): APIClientOptions {
	return { ...CLI_API_OPTIONS, token: context.bootstrapToken }
}

/** A token timestamp to the minute, e.g. `2026-04-08 10:15Z`; `—` when absent. */
export function formatTokenTimestamp(value?: Date): string {
	if (!value) {
		return '—'
	}

	return value
		.toISOString()
		.replace(/:\d{2}\.\d{3}Z$/, 'Z')
		.replace('T', ' ')
}

/** Tokens by name, and the most recently modified first among tokens sharing a name. */
export function sortTokens(tokens: AccountOwnedAPIToken[]): AccountOwnedAPIToken[] {
	return [...tokens].sort((left, right) => {
		const nameComparison = left.name.localeCompare(right.name)
		if (nameComparison !== 0) {
			return nameComparison
		}

		return (right.modifiedOn?.getTime() ?? 0) - (left.modifiedOn?.getTime() ?? 0)
	})
}

/** The heading every operation prints: what it does, the account, and the token name. */
export function logOperationHeader(
	context: TokenCommandContext,
	action: string,
	name?: string
): void {
	const { logger, theme } = context
	logLine(logger)
	logLine(logger, `${yellow('tokens', theme)} ${dim(action, theme)}`)
	logLine(
		logger,
		`${dim('Account:', theme)} ${green(context.accountId, theme)} ${whiteDim(`(${context.accountSource})`, theme)}`
	)
	if (name) {
		logLine(logger, `${dim('Name:', theme)} ${green(name, theme)}`)
	}
}

async function promptForTokenName(
	logger: ConsolaInstance,
	theme: ReturnType<typeof createCliTheme>,
	message: string
): Promise<string | null> {
	while (true) {
		const selected = await logger.prompt(message, {
			type: 'text',
			placeholder: 'preview',
			cancel: 'symbol'
		})

		if (typeof selected === 'symbol') {
			logLine(logger, dim('Cancelled', theme))
			return null
		}

		const trimmedValue = selected.trim()
		if (trimmedValue) {
			return trimmedValue
		}

		logger.error('Token name is required.')
	}
}

/**
 * @description The token name to act on, normalised to the `devflare-` prefix: the one given,
 * or one asked for.
 *
 * @param requestedName - the name from the command line, if any.
 * @param context - the operation's context; `canPrompt` decides whether asking is possible.
 * @param promptMessage - the question to ask.
 * @returns the normalised name, or `null` when the user cancelled the prompt.
 * @throws when no name was given and standard input already held the bootstrap token.
 */
export async function resolveTokenName(
	requestedName: string | undefined,
	context: TokenCommandContext,
	promptMessage: string
): Promise<string | null> {
	if (!requestedName && !context.canPrompt) {
		throw new Error(
			'Name the token, e.g. --new preview: standard input held the bootstrap token, so devflare cannot ask for the name.'
		)
	}

	const rawName =
		requestedName ?? (await promptForTokenName(context.logger, context.theme, promptMessage))
	if (!rawName) {
		return null
	}

	return normalizeDevflareTokenName(rawName)
}
