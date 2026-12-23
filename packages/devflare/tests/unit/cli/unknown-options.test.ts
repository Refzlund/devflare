import { describe, expect, test } from 'bun:test'
import { COMMANDS } from '../../../src/cli/help'
import { HELP_PAGES } from '../../../src/cli/help-pages/pages'
import { parseArgs, runCli } from '../../../src/cli/index'
import { acceptedOptions, describeUnknownOptions } from '../../../src/cli/unknown-options'

const problems = (line: string) => {
	const { command, options } = parseArgs(line.split(' '))
	return describeUnknownOptions(command, options)
}

describe('unknown options', () => {
	test('a misspelt option names the one that was meant', () => {
		expect(problems('deploy --prod --dryrun')).toEqual([
			'Unknown option --dryrun for `devflare deploy`. Did you mean --dry-run?'
		])
		expect(problems('deploy --prod --mesage hello')[0]).toContain('Did you mean --message?')
		expect(problems('productions rollback --aply')[0]).toContain('Did you mean --apply?')
	})

	test('one that resembles nothing gets no guess', () => {
		expect(problems('dev --full')).toEqual(['Unknown option --full for `devflare dev`.'])
		expect(problems('build -x')).toEqual(['Unknown option --x for `devflare build`.'])
	})

	test('a value written after "=" is explained, and never repeated', () => {
		expect(problems('build --env=production')).toEqual([
			'Write --env and its value with a space between them, not with "=".'
		])
		expect(problems('secrets --valu=hunter2').join()).not.toContain('hunter2')
		expect(problems('secrets --valu hunter2').join()).not.toContain('hunter2')
	})

	test('an option of other commands is refused where it would do nothing', () => {
		expect(problems('dev --env preview')).toEqual(['`devflare dev` has no --env.'])
	})

	test('every option is named, not only the first', () => {
		expect(problems('deploy --one --two')).toHaveLength(2)
	})

	test('everything the help pages show is accepted, their examples included', () => {
		for (const page of HELP_PAGES) {
			const [command] = page.path
			if (!command) continue
			const examples = (page.examples ?? []).flatMap(({ command: line }) =>
				line.split('|').filter((part) => part.trim().startsWith('devflare '))
			)
			for (const line of examples) {
				expect([line, problems(line.trim().replace(/^devflare /, ''))]).toEqual([line, []])
			}
		}
	})

	test('every command accepts what only changes the printing', () => {
		for (const command of COMMANDS) {
			for (const option of ['help', 'version', 'debug', 'no-color']) {
				expect(acceptedOptions(command).has(option)).toBe(true)
			}
		}
	})

	test('spellings the commands read but the help leaves out still work', () => {
		expect(problems('previews cleanup --identifier pr-1')).toEqual([])
		expect(problems('build --preview pr-1 --branch-name feature')).toEqual([])
		expect(problems('deploy --prod --force')).toEqual([])
		expect(problems('dev --cwd ./app')).toEqual([])
	})

	test('the command does not run', async () => {
		// Without the check, `ai` would print its table and end with 0.
		expect(await runCli(['ai', '--bogus'], { silent: true })).toEqual({ exitCode: 1 })
		expect((await runCli(['ai', '--bogus', '--help'], { silent: true })).exitCode).toBe(0)
	})
})
