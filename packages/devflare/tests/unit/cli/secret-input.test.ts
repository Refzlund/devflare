import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readAllInput, readHiddenLine, type SecretInputStream } from '../../../src/cli/secret-input'

/** A fake stdin: a terminal (raw mode recorded) or a pipe. Nothing here is a real secret. */
class FakeInput extends EventEmitter {
	rawModes: boolean[] = []
	paused = true
	readonly isTTY: boolean
	readonly setRawMode?: (mode: boolean) => void

	constructor(options: { tty: boolean }) {
		super()
		this.isTTY = options.tty
		if (options.tty) {
			this.setRawMode = (mode: boolean) => {
				this.rawModes.push(mode)
			}
		}
	}

	resume(): this {
		this.paused = false
		return this
	}

	pause(): this {
		this.paused = true
		return this
	}
}

function createOutput(): { written: string[]; write: (text: string) => void } {
	const written: string[] = []
	return { written, write: (text: string) => written.push(text) }
}

function asInput(input: FakeInput): SecretInputStream {
	return input as unknown as SecretInputStream
}

describe('readHiddenLine', () => {
	test('reads typed characters until Enter, echoes nothing, and restores cooked mode', async () => {
		const input = new FakeInput({ tty: true })
		const output = createOutput()
		const reading = readHiddenLine('Token: ', { input: asInput(input), output })

		input.emit('data', 'fake-')
		input.emit('data', Buffer.from('value'))
		input.emit('data', '\r')

		expect(await reading).toBe('fake-value')
		expect(output.written).toEqual(['Token: ', '\n'])
		expect(input.rawModes).toEqual([true, false])
		expect(input.paused).toBe(true)
		expect(input.listenerCount('data')).toBe(0)
	})

	test('applies backspace, and skips arrow keys and bracketed-paste markers whole', async () => {
		const input = new FakeInput({ tty: true })
		const reading = readHiddenLine('Token: ', { input: asInput(input), output: createOutput() })

		input.emit('data', 'abX\u007f')
		input.emit('data', '\u001b[D\u001b[1;5C')
		input.emit('data', '\u001b[200~pasted\u001b[201~\n')

		expect(await reading).toBe('abpasted')
	})

	test('returns null on Ctrl-C and still restores cooked mode', async () => {
		const input = new FakeInput({ tty: true })
		const reading = readHiddenLine('Token: ', { input: asInput(input), output: createOutput() })

		input.emit('data', 'half\u0003')

		expect(await reading).toBeNull()
		expect(input.rawModes).toEqual([true, false])
	})

	test('returns null on Ctrl-D before anything is typed, and the text after something is', async () => {
		const empty = new FakeInput({ tty: true })
		const emptyReading = readHiddenLine('Token: ', {
			input: asInput(empty),
			output: createOutput()
		})
		empty.emit('data', '\u0004')
		expect(await emptyReading).toBeNull()

		const typed = new FakeInput({ tty: true })
		const typedReading = readHiddenLine('Token: ', {
			input: asInput(typed),
			output: createOutput()
		})
		typed.emit('data', 'abc\u0004')
		expect(await typedReading).toBe('abc')
	})

	test('rejects on a stream error and restores cooked mode', async () => {
		const input = new FakeInput({ tty: true })
		const reading = readHiddenLine('Token: ', { input: asInput(input), output: createOutput() })

		input.emit('error', new Error('terminal went away'))

		await expect(reading).rejects.toThrow('terminal went away')
		expect(input.rawModes).toEqual([true, false])
	})

	test('refuses a stream that is not a terminal', () => {
		expect(() =>
			readHiddenLine('Token: ', {
				input: asInput(new FakeInput({ tty: false })),
				output: createOutput()
			})
		).toThrow('A hidden prompt needs an interactive terminal.')
	})
})

describe('readAllInput', () => {
	test('reads a pipe to its end and trims the trailing newline', async () => {
		const input = new FakeInput({ tty: false })
		const reading = readAllInput(asInput(input))

		input.emit('data', 'fake-piped-')
		input.emit('data', Buffer.from('value\n'))
		input.emit('end')

		expect(await reading).toBe('fake-piped-value')
		expect(input.listenerCount('data')).toBe(0)
	})

	test('returns an empty string for an empty pipe', async () => {
		const input = new FakeInput({ tty: false })
		const reading = readAllInput(asInput(input))
		input.emit('end')
		expect(await reading).toBe('')
	})

	test('refuses a terminal, which would never end', () => {
		expect(() => readAllInput(asInput(new FakeInput({ tty: true })))).toThrow(
			'Standard input is a terminal, not a pipe'
		)
	})
})
