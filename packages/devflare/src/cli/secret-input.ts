/*
	──────────────────────────────────────────────────────────────────────────────
	                    Reading a secret without the command line
	──────────────────────────────────────────────────────────────────────────────
	A secret passed as a command-line argument sits in the process's argument list
	for as long as the process runs, where any other process of the same user can
	read it (on Linux, `/proc/<pid>/cmdline` is readable by every user). These two
	readers take a secret from a hidden terminal prompt or from standard input
	instead, so it never becomes an argument.

	→ GOTCHA: the hidden prompt must put the terminal back in cooked mode on EVERY
	  exit path, Ctrl-C included, or the user's shell is left echoing nothing.
	→ NOTE: both readers work on Node's stream interface, not Bun's, because the
	  published CLI runs under `node` (`bin/devflare.js`).
*/

/** The part of a readable terminal or pipe the secret readers use. */
export interface SecretInputStream {
	/** True when the stream is an interactive terminal. */
	isTTY?: boolean
	/** Switches a terminal between raw (no echo, no line editing) and cooked mode. */
	setRawMode?: (mode: boolean) => unknown
	on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
	on(event: 'end', listener: () => void): unknown
	on(event: 'error', listener: (error: Error) => void): unknown
	removeListener(event: 'data', listener: (chunk: Buffer | string) => void): unknown
	removeListener(event: 'end', listener: () => void): unknown
	removeListener(event: 'error', listener: (error: Error) => void): unknown
	resume(): unknown
	pause(): unknown
}

/** The part of a writable stream the hidden prompt writes its question to. */
export interface SecretOutputStream {
	write(text: string): unknown
}

const CTRL_C = '\u0003'
const CTRL_D = '\u0004'
const BACKSPACE = '\u0008'
const DELETE = '\u007f'
const ESCAPE = '\u001b'

// Bracketed-paste markers a terminal may wrap pasted text in; they are not part
// of the secret.
const BRACKETED_PASTE_MARKERS = [`${ESCAPE}[200~`, `${ESCAPE}[201~`] as const

/** Removes bracketed-paste markers, which arrive with pasted text but are not part of it. */
function stripPasteMarkers(text: string): string {
	return BRACKETED_PASTE_MARKERS.reduce((current, marker) => current.split(marker).join(''), text)
}

/**
 * @description Find where an escape sequence that starts at `start` ends.
 *
 * @param characters - the chunk, split into characters.
 * @param start - the index of the ESC character.
 * @returns the index of the sequence's last character: the final byte of a CSI or SS3
 *   sequence (`ESC [ … A`, `ESC O P`), or the one character after a bare ESC.
 */
function skipEscapeSequence(characters: string[], start: number): number {
	const introducer = characters[start + 1]
	if (introducer !== '[' && introducer !== 'O') {
		return Math.min(start + 1, characters.length - 1)
	}

	for (let index = start + 2; index < characters.length; index++) {
		// A CSI sequence ends at its first byte in the range @ to ~.
		if (characters[index] >= '@' && characters[index] <= '~') {
			return index
		}
	}

	return characters.length - 1
}

/**
 * @description Ask for a secret on an interactive terminal without echoing it.
 *
 * Puts the terminal in raw mode, collects characters until Enter, and writes a
 * newline once the secret is in. Backspace removes the last character; Ctrl-C
 * cancels. Raw mode is switched off again on every exit path.
 *
 * @param question - the text shown before the cursor, e.g. `Bootstrap token: `.
 * @param io.input - the terminal to read from; it must be a TTY that supports raw mode.
 * @param io.output - where the question and the closing newline are written (stderr, so
 *   standard output stays clean for the command's result).
 * @returns the secret, trimmed of surrounding whitespace, or `null` when the user
 *   cancelled with Ctrl-C or ended the input (Ctrl-D) before typing anything.
 * @throws when `input` is not a terminal that supports raw mode.
 */
export function readHiddenLine(
	question: string,
	io: { input: SecretInputStream; output: SecretOutputStream }
): Promise<string | null> {
	const { input, output } = io
	if (!input.isTTY || typeof input.setRawMode !== 'function') {
		throw new Error('A hidden prompt needs an interactive terminal.')
	}

	const setRawMode = input.setRawMode.bind(input)
	output.write(question)
	setRawMode(true)
	input.resume()

	return new Promise<string | null>((resolve, reject) => {
		let typed = ''

		const finish = (value: string | null, error?: Error) => {
			input.removeListener('data', onData)
			input.removeListener('error', onError)
			setRawMode(false)
			input.pause()
			output.write('\n')
			if (error) {
				reject(error)
				return
			}
			resolve(value === null ? null : value.trim())
		}

		const onError = (error: Error) => finish(null, error)

		const onData = (chunk: Buffer | string) => {
			const characters = Array.from(stripPasteMarkers(String(chunk)))
			for (let index = 0; index < characters.length; index++) {
				const character = characters[index]

				// An arrow key or other escape sequence (`ESC [ A`) moves nothing in a hidden
				// field; skip it whole, or its tail would be typed into the secret.
				if (character === ESCAPE) {
					index = skipEscapeSequence(characters, index)
					continue
				}

				if (character === '\r' || character === '\n') {
					finish(typed)
					return
				}

				if (character === CTRL_C) {
					finish(null)
					return
				}

				if (character === CTRL_D) {
					finish(typed ? typed : null)
					return
				}

				if (character === BACKSPACE || character === DELETE) {
					typed = typed.slice(0, -1)
					continue
				}

				// Any other control character (a tab, a bell) is not part of a token.
				if (character < ' ') {
					continue
				}

				typed += character
			}
		}

		input.on('data', onData)
		input.on('error', onError)
	})
}

/**
 * @description Read all of standard input as one secret.
 *
 * For a piped secret (`devflare tokens --token-stdin < file`, or a password
 * manager's CLI piped in). Reads until the stream ends.
 *
 * @param input - the stream to drain; it must NOT be an interactive terminal, since a
 *   terminal never ends on its own and this would wait forever.
 * @returns the text, trimmed of surrounding whitespace (a trailing newline from `echo` or a
 *   file is not part of the secret). An empty string when the stream held nothing.
 * @throws when `input` is an interactive terminal, or when the stream errors.
 */
export function readAllInput(input: SecretInputStream): Promise<string> {
	if (input.isTTY) {
		throw new Error(
			'Standard input is a terminal, not a pipe; pipe the secret in, or leave out the flag to be prompted.'
		)
	}

	return new Promise<string>((resolve, reject) => {
		const chunks: string[] = []

		const cleanUp = () => {
			input.removeListener('data', onData)
			input.removeListener('end', onEnd)
			input.removeListener('error', onError)
		}
		const onData = (chunk: Buffer | string) => {
			chunks.push(String(chunk))
		}
		const onEnd = () => {
			cleanUp()
			resolve(chunks.join('').trim())
		}
		const onError = (error: Error) => {
			cleanUp()
			reject(error)
		}

		input.on('data', onData)
		input.on('end', onEnd)
		input.on('error', onError)
		input.resume()
	})
}
