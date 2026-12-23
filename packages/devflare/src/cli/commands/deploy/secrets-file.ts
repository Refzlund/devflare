/*
	──────────────────────────────────────────────
	   `devflare deploy --secrets-file <path>`
	──────────────────────────────────────────────
	Hands Wrangler the option of the same name, so a version's code and its
	secrets go online together.

	→ KEY: devflare passes the PATH on and never opens the file. No value can
	  reach devflare's output, its deploy metadata or a process's arguments, and
	  there is no second reader of the format to disagree with Wrangler's.
*/

import { resolve } from 'pathe'
import type { FileSystem } from '../../dependencies'
import type { ParsedArgs } from '../../index'

const OPTION = 'secrets-file'

/** What a slip of the option's name comes down to without case, dashes and underscores. */
const NEAR_MISSES = new Set(['secretsfile', 'secretfile'])

/**
 * @description Reads the option and makes sure it names a file, before a deploy
 * builds or creates anything.
 * @param options - the command line's options
 * @param cwd - the directory a relative path starts from
 * @param fs - the file system
 * @returns the file's absolute path, or `undefined` when the option is absent
 * @throws when the option has no value, is misspelt or written
 *   `--secrets-file=<path>`, or names something that is not a file
 */
export async function resolveSecretsFile(
	options: ParsedArgs['options'],
	cwd: string,
	fs: Pick<FileSystem, 'stat'>
): Promise<string | undefined> {
	// The command line ignores keys it does not know, `--key=value` among them, and
	// a deploy that quietly went up without its secrets is the worst way to say so.
	const misspelt = Object.keys(options).find(isNearMiss)
	if (misspelt !== undefined) {
		throw new Error(
			`Unknown option --${misspelt.split('=')[0]}${misspelt.includes('=') ? '=…' : ''}. ` +
				`Write it as --${OPTION} <path>, with a space.`
		)
	}

	const value = options[OPTION]
	if (value === undefined) {
		return undefined
	}

	if (typeof value !== 'string' || value.trim() === '') {
		throw new Error(`--${OPTION} needs a path, e.g. \`--${OPTION} ./production.secrets.json\`.`)
	}

	const path = resolve(cwd, value)
	let isFile: boolean
	try {
		isFile = (await fs.stat(path)).isFile()
	} catch (cause) {
		throw new Error(`Could not open the --${OPTION} ${path}. Nothing was deployed.`, { cause })
	}
	if (!isFile) {
		throw new Error(`--${OPTION} ${path} is not a file. Nothing was deployed.`)
	}

	return path
}

/**
 * @description Whether a command-line key was meant to be this option but is not.
 * @param key - the key as it was parsed, without its leading dashes
 * @returns `true` for a misspelling or the `=` form
 */
function isNearMiss(key: string): boolean {
	const name = key.split('=')[0] ?? ''
	return key !== OPTION && NEAR_MISSES.has(name.toLowerCase().replace(/[-_]/g, ''))
}

/**
 * @description What a successful deploy says about the secrets it sent.
 * @param path - the file's absolute path
 * @param workerName - the Worker that was uploaded to
 * @param versionOnly - whether the upload made a version without deploying it,
 *   whose secrets have a command of their own
 * @returns one line
 */
export function describeUploadedSecrets(
	path: string,
	workerName: string,
	versionOnly: boolean
): string {
	const command = versionOnly ? 'wrangler versions secret delete' : 'wrangler secret delete'
	return (
		`Runtime secrets: Wrangler was given the ones in ${path}. Any other secret the Worker already ` +
		`had is still set; remove one with \`${command} <NAME> --name ${workerName}\`.`
	)
}
