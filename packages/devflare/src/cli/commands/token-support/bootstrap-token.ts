import type { ParsedArgs } from '../../index'
import {
	readAllInput,
	readHiddenLine,
	type SecretInputStream,
	type SecretOutputStream
} from '../../secret-input'

/*
	──────────────────────────────────────────────────────────────────────────────
	                    Where the bootstrap token comes from
	──────────────────────────────────────────────────────────────────────────────
	The bootstrap token can make any token on its account, so it is the most
	powerful credential `devflare tokens` touches. Three sources, safest first:

	  1. a hidden prompt, when no token is given and standard input is a terminal;
	  2. standard input, with `--token-stdin` (a pipe from a password manager);
	  3. the first positional argument, kept so existing scripts keep working.

	→ GOTCHA: the third puts the token in the process's argument list for as long
	  as devflare runs, where other processes of the same user can read it (and, on
	  Linux, every user, through /proc/<pid>/cmdline). It still works, and it warns.
*/

/** The streams and clock the tokens command reads, injectable for tests. */
export interface TokenCommandIO {
	/** Standard input: the terminal for the hidden prompt, or the pipe for `--token-stdin`. */
	stdin: SecretInputStream
	/** Where the hidden prompt writes its question, so standard output stays the result. */
	stderr: SecretOutputStream
	/** The current time, for `--expires` durations. */
	now: () => Date
}

/** The real process streams and clock. */
export function processTokenCommandIO(): TokenCommandIO {
	return {
		stdin: process.stdin as unknown as SecretInputStream,
		stderr: process.stderr,
		now: () => new Date()
	}
}

/** How the bootstrap token reached devflare; decides the warning and whether prompts can follow. */
export type BootstrapTokenSource = 'argument' | 'stdin' | 'prompt'

/** The outcome of looking for the bootstrap token. */
export type BootstrapTokenResult =
	| { kind: 'token'; token: string; source: BootstrapTokenSource }
	| { kind: 'cancelled' }
	| { kind: 'error'; message: string }

/** The warning printed when the bootstrap token arrives as a command-line argument. */
export const ARGUMENT_TOKEN_WARNING =
	'The bootstrap token was passed as an argument, where other processes on this machine can read it while devflare runs. Leave it out to be asked for it, or pipe it in with --token-stdin.'

/**
 * @description Find the bootstrap token: the positional argument, standard input, or a hidden prompt.
 *
 * @param parsed - the parsed command line; `args[0]` is the positional token when present.
 * @param io - the streams to read from.
 * @returns the token and its source; `cancelled` when the user cancelled the prompt; or an
 *   error a person can act on (two sources given, an empty pipe, no terminal to prompt on).
 */
export async function readBootstrapToken(
	parsed: ParsedArgs,
	io: TokenCommandIO
): Promise<BootstrapTokenResult> {
	const positional = parsed.args[0]?.trim()
	const fromStdin = parsed.options['token-stdin']

	if (fromStdin !== undefined && fromStdin !== true) {
		return {
			kind: 'error',
			message: `--token-stdin takes no value; "${fromStdin}" looks like an argument that belongs elsewhere.`
		}
	}

	if (positional && fromStdin === true) {
		return {
			kind: 'error',
			message: 'Give the bootstrap token one way: as an argument or with --token-stdin, not both.'
		}
	}

	if (positional) {
		return { kind: 'token', token: positional, source: 'argument' }
	}

	if (fromStdin === true) {
		if (io.stdin.isTTY) {
			return {
				kind: 'error',
				message:
					'--token-stdin reads a pipe, but standard input is a terminal. Pipe the token in, or leave out --token-stdin to be asked for it.'
			}
		}
		const piped = await readAllInput(io.stdin)
		return piped
			? { kind: 'token', token: piped, source: 'stdin' }
			: { kind: 'error', message: 'Standard input held no bootstrap token.' }
	}

	if (io.stdin.isTTY && typeof io.stdin.setRawMode === 'function') {
		const typed = await readHiddenLine('Bootstrap token (input hidden): ', {
			input: io.stdin,
			output: io.stderr
		})
		if (typed === null) {
			return { kind: 'cancelled' }
		}
		return typed
			? { kind: 'token', token: typed, source: 'prompt' }
			: { kind: 'error', message: 'No bootstrap token was entered.' }
	}

	return {
		kind: 'error',
		message:
			'No bootstrap token. Run devflare tokens in a terminal to be asked for it, or pipe it in with --token-stdin.'
	}
}
