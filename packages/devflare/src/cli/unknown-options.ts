// =============================================================================
// Unknown options — an option no command reads is refused, not skipped
// =============================================================================
//
// → KEY: a skipped option changes what a command does without a word. `devflare deploy --prod
//   --dryrun` would put the Worker online.
// → KEY: the help pages are the list. An option that a command starts to read has to be in its help
//   page, or it is refused.

import { HELP_PAGES } from './help-pages/pages'
import { COMMON_OPTIONS } from './help-pages/shared'

/** Accepted by every command: they change what is printed, and a command that has no use for one loses nothing. */
const EVERYWHERE = ['help', 'version', 'debug', 'no-color']

/** Read by the command but left out of its help page: another spelling of an option that is in it, or for tests. */
const UNDOCUMENTED: Record<string, string[]> = {
	build: ['preview', 'branch-name'],
	deploy: ['force'],
	dev: ['cwd'],
	previews: ['identifier'],
	workspace: ['cwd']
}

/** Commands that only print about devflare itself, whatever comes with them. */
const UNCHECKED = new Set(['help', 'version'])

/** The `--name`s in a line of help. */
function optionNames(text: string): string[] {
	return [...text.matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1] as string)
}

/**
 * The options a command accepts, its subcommands' included.
 *
 * @param command - a top-level command
 * @returns their names, without dashes
 */
export function acceptedOptions(command: string): Set<string> {
	const pages = HELP_PAGES.filter((page) => page.path[0] === command)
	return new Set([
		...EVERYWHERE,
		...(UNDOCUMENTED[command] ?? []),
		...pages.flatMap((page) => page.usage.flatMap(optionNames)),
		...pages.flatMap((page) => (page.options ?? []).flatMap((entry) => optionNames(entry.command)))
	])
}

/** How many letters have to be added, left out or changed to turn one word into the other. */
function distance(from: string, to: string): number {
	let row = Array.from({ length: to.length + 1 }, (_, index) => index)
	for (let i = 1; i <= from.length; i++) {
		const next = [i]
		for (let j = 1; j <= to.length; j++) {
			const changed = (row[j - 1] as number) + (from[i - 1] === to[j - 1] ? 0 : 1)
			next.push(Math.min(changed, (row[j] as number) + 1, (next[j - 1] as number) + 1))
		}
		row = next
	}
	return row[to.length] as number
}

/** The accepted option that was probably meant: the same without dashes and case, or at most two letters away. */
function closest(name: string, accepted: Set<string>): string | undefined {
	const plain = (option: string) => option.toLowerCase().replace(/[-_]/g, '')
	const ranked = [...accepted]
		.map((option) => ({ option, away: distance(plain(name), plain(option)) }))
		.sort((a, b) => a.away - b.away)
	const [best] = ranked
	// In a short name two letters are most of it.
	return best && best.away <= (plain(name).length < 5 ? 1 : 2) ? best.option : undefined
}

/**
 * What is wrong with the options a command was given.
 *
 * @param command - the top-level command
 * @param options - as `parseArgs` read them
 * @returns one sentence per option nobody reads, or an empty list. Never a value: it may be a secret.
 */
export function describeUnknownOptions(
	command: string,
	options: Record<string, string | boolean>
): string[] {
	if (UNCHECKED.has(command)) return []

	const accepted = acceptedOptions(command)
	const elsewhere = new Set(COMMON_OPTIONS.flatMap((entry) => optionNames(entry.command)))
	return Object.keys(options)
		.filter((key) => !accepted.has(key))
		.map((key) => {
			const [name = '', value] = key.split('=', 2)
			if (value !== undefined && accepted.has(name)) {
				return `Write --${name} and its value with a space between them, not with "=".`
			}
			if (elsewhere.has(name)) return `\`devflare ${command}\` has no --${name}.`

			const meant = closest(name, accepted)
			return `Unknown option --${name} for \`devflare ${command}\`.${meant ? ` Did you mean --${meant}?` : ''}`
		})
}
