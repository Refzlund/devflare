import { afterEach, describe, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { runTokenCommand } from '../../../src/cli/commands/token'
import type { TokenCommandIO } from '../../../src/cli/commands/token-support/bootstrap-token'
import type { ParsedArgs } from '../../../src/cli/index'
import type { SecretInputStream } from '../../../src/cli/secret-input'
import { jsonResponse } from '../../helpers/cloudflare-api'
import { createLogger, stripAnsi, type TestLogger } from '../../helpers/mock-logger'

/*
	`devflare tokens` with chosen permissions, the read-back, --show, --list-flags
	and the bootstrap token's sources, against a fake Cloudflare. Every token value
	here is a made-up string; nothing reaches the network.
*/

const ACCOUNT_ID = 'acc_123'
const ACCOUNT_KEY = `com.cloudflare.api.account.${ACCOUNT_ID}`
const ZONE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const WORKER_TAG = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const FAKE_BOOTSTRAP = 'fake-bootstrap-token'
const FAKE_SECRET = 'fake-created-secret'
const NOW = new Date('2026-12-06T10:00:00Z')

const GROUPS = [
	{ id: 'g-d1-read', name: 'D1 Read', scopes: ['com.cloudflare.api.account'] },
	{ id: 'g-d1-write', name: 'D1 Write', scopes: ['com.cloudflare.api.account'] },
	{
		id: 'g-workers-scripts-write',
		name: 'Workers Scripts Write',
		scopes: ['com.cloudflare.api.account']
	},
	{
		id: 'g-routes-write',
		name: 'Workers Routes Write',
		scopes: ['com.cloudflare.api.account.zone']
	},
	{
		id: 'g-worker-editor',
		name: 'Individual Workers Editor',
		scopes: ['com.cloudflare.edge.worker.script']
	},
	{ id: 'g-tokens-write', name: 'Account API Tokens Write', scopes: ['com.cloudflare.api.account'] }
]

interface RecordedRequest {
	method: string
	path: string
	authorization: string | null
	body?: Record<string, unknown>
}

interface FakeCloudflareOptions {
	/** Change what Cloudflare "stores" before the read-back returns it. */
	storedTransform?: (stored: Record<string, unknown>) => Record<string, unknown>
	/** Answer the read-back with a refusal. */
	refuseRead?: boolean
	/** Answer the delete with a refusal. */
	refuseDelete?: boolean
	/** The account's tokens, for --show. */
	tokens?: Array<Record<string, unknown>>
	/** Answer the create request with this instead of creating the token. */
	createResponse?: () => Response
}

function refusal(message: string): Response {
	return new Response(
		JSON.stringify({
			success: false,
			errors: [{ code: 9109, message }],
			messages: [],
			result: null
		}),
		{ status: 403, headers: { 'Content-Type': 'application/json' } }
	)
}

/** Install a fake Cloudflare API on `fetch`, and return the requests it receives. */
function installFakeCloudflare(options: FakeCloudflareOptions = {}): RecordedRequest[] {
	const requests: RecordedRequest[] = []
	let created: Record<string, unknown> | undefined

	globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input))
		const path = url.pathname.replace('/client/v4', '')
		const method = init?.method ?? 'GET'
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
		requests.push({
			method,
			path: `${path}${url.search}`,
			authorization: new Headers(init?.headers).get('Authorization'),
			body
		})

		if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/tokens/permission_groups`) {
			return jsonResponse(GROUPS)
		}
		if (method === 'GET' && path === '/zones') {
			const name = url.searchParams.get('name')
			return jsonResponse(name === 'example.com' ? [{ id: ZONE_ID, name: 'example.com' }] : [])
		}
		if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/workers/scripts`) {
			return jsonResponse([{ id: 'cloudenv-spike-a', tag: WORKER_TAG }])
		}
		if (method === 'POST' && path === `/accounts/${ACCOUNT_ID}/tokens` && options.createResponse) {
			return options.createResponse()
		}
		if (method === 'POST' && path === `/accounts/${ACCOUNT_ID}/tokens`) {
			created = { id: 'tok_new', ...body }
			return jsonResponse({ id: 'tok_new', name: body?.name, value: FAKE_SECRET })
		}
		if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`) {
			if (options.refuseRead || !created) return refusal('not allowed to read tokens')
			const policies = (created.policies as Array<Record<string, unknown>>).map((policy) => ({
				...policy,
				permission_groups: (policy.permission_groups as Array<{ id: string }>).map((group) => ({
					id: group.id,
					name: GROUPS.find((candidate) => candidate.id === group.id)?.name
				}))
			}))
			const stored = { ...created, policies, status: 'active' }
			return jsonResponse(options.storedTransform ? options.storedTransform(stored) : stored)
		}
		if (method === 'DELETE' && path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`) {
			return options.refuseDelete
				? refusal('not allowed to delete tokens')
				: jsonResponse({ id: 'tok_new' })
		}
		if (method === 'GET' && path === `/accounts/${ACCOUNT_ID}/tokens`) {
			return jsonResponse(options.tokens ?? [])
		}
		const detail = options.tokens?.find(
			(token) => path === `/accounts/${ACCOUNT_ID}/tokens/${token.id}`
		)
		if (method === 'GET' && detail) {
			return jsonResponse(detail)
		}

		throw new Error(`Unexpected request: ${method} ${path}${url.search}`)
	}) as unknown as typeof fetch

	return requests
}

/** A fake standard input: a pipe that delivers `piped` once read, or a terminal that types `typed`. */
class FakeStdin extends EventEmitter {
	readonly isTTY: boolean
	readonly setRawMode?: (mode: boolean) => void
	resumed = false

	constructor(private readonly content: { piped?: string; typed?: string; tty: boolean }) {
		super()
		this.isTTY = content.tty
		if (content.tty) this.setRawMode = () => {}
	}

	resume(): this {
		this.resumed = true
		queueMicrotask(() => {
			if (this.content.tty && this.content.typed !== undefined) {
				this.emit('data', this.content.typed)
			}
			if (!this.content.tty) {
				if (this.content.piped) this.emit('data', this.content.piped)
				this.emit('end')
			}
		})
		return this
	}

	pause(): this {
		return this
	}
}

function createIO(stdin: FakeStdin): { io: TokenCommandIO; stderr: string[] } {
	const stderr: string[] = []
	return {
		io: {
			stdin: stdin as unknown as SecretInputStream,
			stderr: { write: (text: string) => stderr.push(text) },
			now: () => NOW
		},
		stderr
	}
}

/** Standard input that is neither touched nor a terminal: the bootstrap token is an argument. */
function quietIO() {
	return createIO(new FakeStdin({ tty: false }))
}

function tokensCommand(options: ParsedArgs['options'], args = [FAKE_BOOTSTRAP]): ParsedArgs {
	return { command: 'tokens', args, options: { account: ACCOUNT_ID, ...options } }
}

function rendered(logger: TestLogger): string {
	return logger.messages.map((message) => stripAnsi(message.args.join(' '))).join('\n')
}

function createdBody(requests: RecordedRequest[]): Record<string, unknown> | undefined {
	return requests.find((request) => request.method === 'POST')?.body
}

const originalFetch = globalThis.fetch

afterEach(() => {
	globalThis.fetch = originalFetch
})

describe('devflare tokens --new --flags', () => {
	test('makes a token with exactly the flags named, on the zone named, and reads it back', async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({
				new: 'routes',
				flags: 'D1_READ, workers routes write',
				zones: 'example.com',
				expires: '30d',
				'allow-ip': '203.0.113.7, 2001:db8::/48',
				'deny-ip': '203.0.113.9'
			}),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 0, output: FAKE_SECRET })
		expect(createdBody(requests)).toEqual({
			name: 'devflare-routes',
			policies: [
				{
					effect: 'allow',
					resources: { [ACCOUNT_KEY]: '*' },
					permission_groups: [{ id: 'g-d1-read' }]
				},
				{
					effect: 'allow',
					resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
					permission_groups: [{ id: 'g-routes-write' }]
				}
			],
			expires_on: '2027-01-05T10:00:00Z',
			condition: {
				request_ip: { in: ['203.0.113.7/32', '2001:db8::/48'], not_in: ['203.0.113.9/32'] }
			}
		})
		expect(
			requests.some(
				(r) => r.method === 'GET' && r.path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`
			)
		).toBe(true)
		expect(requests.some((r) => r.method === 'DELETE')).toBe(false)
		expect(requests.every((r) => r.authorization === `Bearer ${FAKE_BOOTSTRAP}`)).toBe(true)

		const output = rendered(logger)
		expect(output).toContain(`zone example.com (${ZONE_ID})`)
		expect(output).toContain('Read back from Cloudflare: it stored exactly what was asked for.')
		expect(output).toContain('The bootstrap token was passed as an argument')
	})

	test("accepts the dashboard's _EDIT spelling and says which API group it used", async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'db', flags: 'D1_EDIT' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(createdBody(requests)?.policies).toEqual([
			{
				effect: 'allow',
				resources: { [ACCOUNT_KEY]: '*' },
				permission_groups: [{ id: 'g-d1-write' }]
			}
		])
		expect(rendered(logger)).toContain('Matched D1_EDIT → D1_WRITE')
	})

	test('scopes a single-Worker flag to the Worker named, by its script tag', async () => {
		const requests = installFakeCloudflare()
		const result = await runTokenCommand(
			tokensCommand({
				new: 'spike',
				flags: 'INDIVIDUAL_WORKERS_EDITOR',
				workers: 'cloudenv-spike-a'
			}),
			createLogger() as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(createdBody(requests)?.policies).toEqual([
			{
				effect: 'allow',
				resources: {
					[ACCOUNT_KEY]: { [`com.cloudflare.edge.worker.script.${WORKER_TAG}`]: '*' }
				},
				permission_groups: [{ id: 'g-worker-editor' }]
			}
		])
	})

	test('deletes the token and shows no secret when Cloudflare stored something else', async () => {
		const requests = installFakeCloudflare({
			storedTransform: ({ condition: _dropped, ...stored }) => stored
		})
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'ipless', flags: 'D1_READ', 'allow-ip': '203.0.113.7' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([
			`/accounts/${ACCOUNT_ID}/tokens/tok_new`
		])
		const output = rendered(logger)
		expect(output).toContain('so devflare deleted it again and shows no secret')
		expect(output).toContain('allowed IPs: asked for [203.0.113.7/32], stored []')
		expect(output).not.toContain(FAKE_SECRET)
	})

	test('deletes the token when it cannot be read back', async () => {
		const requests = installFakeCloudflare({ refuseRead: true })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'unread', flags: 'D1_READ' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(requests.some((r) => r.method === 'DELETE')).toBe(true)
		expect(rendered(logger)).toContain('could not read the token back')
		expect(rendered(logger)).not.toContain(FAKE_SECRET)
	})

	test('names the token to delete by hand when deleting it fails too', async () => {
		installFakeCloudflare({ refuseRead: true, refuseDelete: true })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'stuck', flags: 'D1_READ' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('Delete token tok_new in the dashboard')
		expect(rendered(logger)).not.toContain(FAKE_SECRET)
	})

	test('sends the create once after a 5xx, and says how to check whether the token exists', async () => {
		const requests = installFakeCloudflare({
			createResponse: () =>
				new Response(
					JSON.stringify({
						success: false,
						errors: [{ code: 502, message: 'bad gateway' }],
						messages: [],
						result: null
					}),
					{ status: 502, headers: { 'Content-Type': 'application/json' } }
				)
		})
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'once' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
		expect(rendered(logger)).toContain(
			'Creating devflare-once failed in a way that does not say whether Cloudflare made it'
		)
		expect(rendered(logger)).toContain('run devflare tokens --show devflare-once to check')
	})

	test('reports a 4xx refusal of the create as it is, since nothing was made', async () => {
		installFakeCloudflare({ createResponse: () => refusal('not allowed to create tokens') })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'refused' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('API Error:')
		expect(rendered(logger)).not.toContain('does not say whether Cloudflare made it')
	})

	test('--dry-run prints the request and creates nothing', async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'plan', flags: 'D1_READ', 'dry-run': true, expires: '2027-01-31' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(JSON.parse(result.output ?? '{}')).toEqual({
			name: 'devflare-plan',
			policies: [
				{
					effect: 'allow',
					resources: { [ACCOUNT_KEY]: '*' },
					permission_groups: [{ id: 'g-d1-read' }]
				}
			],
			expires_on: '2027-01-31T00:00:00Z'
		})
		expect(requests.some((r) => r.method === 'POST')).toBe(false)
	})

	test('refuses unknown and token-managing flags, with suggestions, before creating anything', async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'typo', flags: 'D1_RAED,ACCOUNT_API_TOKENS_WRITE' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(requests.some((r) => r.method === 'POST')).toBe(false)
		const output = rendered(logger)
		expect(output).toContain(
			'"D1_RAED" matches no permission group on this account. Similar flags: D1_READ, D1_WRITE.'
		)
		expect(output).toContain('"ACCOUNT_API_TOKENS_WRITE" manages API tokens')
	})

	test('refuses a zone-scoped flag without --zones, before looking anything up', async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'routes', flags: 'WORKERS_ROUTES_WRITE' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('WORKERS_ROUTES_WRITE applies to zones')
		expect(requests.some((r) => r.path.startsWith('/zones') || r.method === 'POST')).toBe(false)
	})

	test('says what to pass instead when a zone name cannot be looked up', async () => {
		installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'routes', flags: 'WORKERS_ROUTES_WRITE', zones: 'example.app' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain(
			'No zone named "example.app" is visible to the bootstrap token'
		)
	})

	test('keeps the fixed set for a plain --new, sent as before and not read back', async () => {
		const requests = installFakeCloudflare()
		const result = await runTokenCommand(
			tokensCommand({ new: 'plain' }),
			createLogger() as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(Object.keys(createdBody(requests) ?? {})).toEqual(['name', 'policies'])
		expect(requests.some((r) => r.path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`)).toBe(false)
	})

	test('adds an IP filter to the fixed set, sends it, and reads it back', async () => {
		const requests = installFakeCloudflare()
		const result = await runTokenCommand(
			tokensCommand({ new: 'ci', 'allow-ip': '203.0.113.7' }),
			createLogger() as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 0, output: FAKE_SECRET })
		expect(createdBody(requests)?.condition).toEqual({ request_ip: { in: ['203.0.113.7/32'] } })
		expect(requests.some((r) => r.path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`)).toBe(true)
	})

	test('deletes a token whose deny list Cloudflare did not store', async () => {
		const requests = installFakeCloudflare({
			storedTransform: ({ condition: _dropped, ...stored }) => stored
		})
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'denying', flags: 'D1_READ', 'deny-ip': '203.0.113.9' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(requests.some((r) => r.method === 'DELETE')).toBe(true)
		expect(rendered(logger)).toContain('denied IPs: asked for [203.0.113.9/32], stored []')
		expect(rendered(logger)).not.toContain(FAKE_SECRET)
	})

	test('refuses a subdomain for --zones rather than widening to its parent zone', async () => {
		const requests = installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'routes', flags: 'WORKERS_ROUTES_WRITE', zones: 'api.example.com' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('No zone named "api.example.com" is visible')
		expect(requests.some((r) => r.method === 'POST')).toBe(false)
	})

	test('adds an expiry to the fixed set and reads the result back', async () => {
		const requests = installFakeCloudflare()
		const result = await runTokenCommand(
			tokensCommand({ new: 'expiring', expires: '12h' }),
			createLogger() as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(createdBody(requests)?.expires_on).toBe('2026-12-06T22:00:00Z')
		expect(createdBody(requests)?.policies).toEqual([
			{
				effect: 'allow',
				resources: { [ACCOUNT_KEY]: '*' },
				permission_groups: [
					{ id: 'g-d1-read' },
					{ id: 'g-d1-write' },
					{ id: 'g-workers-scripts-write' }
				]
			},
			{
				effect: 'allow',
				resources: { [ACCOUNT_KEY]: { 'com.cloudflare.api.account.zone.*': '*' } },
				permission_groups: [{ id: 'g-routes-write' }]
			}
		])
		expect(requests.some((r) => r.path === `/accounts/${ACCOUNT_ID}/tokens/tok_new`)).toBe(true)
	})
})

describe('devflare tokens: refusals before the bootstrap token is read', () => {
	const cases: Array<[string, ParsedArgs['options'], string]> = [
		[
			'--flags without --new',
			{ list: true, flags: 'D1_READ' },
			'--flags can only be used together with --new.'
		],
		[
			'--zones without --flags',
			{ new: 'x', zones: 'example.com' },
			'--zones and --workers place the permissions named with --flags'
		],
		[
			'--flags beside --all-flags',
			{ new: 'x', flags: 'D1_READ', 'all-flags': true },
			'use one or the other'
		],
		['an empty --flags', { new: 'x', flags: true }, '--flags needs a comma-separated list'],
		['a bad --expires', { new: 'x', expires: 'soon' }, '--expires takes a duration'],
		[
			'a bad --allow-ip',
			{ new: 'x', 'allow-ip': 'example.com' },
			'is not an IP address or CIDR range'
		],
		[
			'--format without --show',
			{ list: true, format: 'json' },
			'--format can only be used together with --show or --list-flags.'
		]
	]

	for (const [label, options, message] of cases) {
		test(`refuses ${label} without asking for the token`, async () => {
			const requests = installFakeCloudflare()
			const stdin = new FakeStdin({ tty: true, typed: 'never-read\r' })
			const { io, stderr } = createIO(stdin)
			const logger = createLogger()
			const result = await runTokenCommand(tokensCommand(options, []), logger as never, {}, io)

			expect(result).toEqual({ exitCode: 1 })
			expect(rendered(logger)).toContain(message)
			expect(stderr).toEqual([])
			expect(stdin.resumed).toBe(false)
			expect(requests).toEqual([])
		})
	}

	test('refuses a stray argument, which a list written without commas leaves behind', async () => {
		installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'x', flags: 'D1_READ' }, [FAKE_BOOTSTRAP, 'D1_WRITE']),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('1 unexpected argument(s): "D1_WRITE"')
	})
})

describe('devflare tokens: a misplaced bootstrap token is never shown', () => {
	const TOKEN_SHAPED = 'Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb7dCe0f'
	const cases: Array<[string, ParsedArgs['options'], string[], string]> = [
		['after --dry-run', { new: 'x', 'dry-run': TOKEN_SHAPED }, [], '--dry-run takes no value'],
		[
			'after --all-flags',
			{ new: 'x', 'all-flags': TOKEN_SHAPED },
			[],
			'--all-flags takes no value'
		],
		['after --list', { list: TOKEN_SHAPED }, [], '--list takes no value'],
		[
			'as the --new name',
			{ new: TOKEN_SHAPED },
			[],
			'The name after --new looks like an API token'
		],
		[
			'as the --show name',
			{ show: TOKEN_SHAPED },
			[],
			'The name after --show looks like an API token'
		],
		[
			'as a second argument',
			{ new: 'x', flags: 'D1_READ' },
			[FAKE_BOOTSTRAP, TOKEN_SHAPED],
			'1 unexpected argument(s): a value shaped like a token'
		],
		[
			'as the --format value',
			{ show: 'x', format: TOKEN_SHAPED },
			[],
			'--format must be "pretty" or "json".'
		],
		[
			'among the flags',
			{ new: 'x', flags: `D1_READ,${TOKEN_SHAPED}` },
			[FAKE_BOOTSTRAP],
			'a value shaped like a token (40 characters, not shown) matches no permission group'
		]
	]

	for (const [label, options, args, message] of cases) {
		test(`refuses one ${label} and does not print it`, async () => {
			installFakeCloudflare()
			const logger = createLogger()
			const result = await runTokenCommand(
				tokensCommand(options, args),
				logger as never,
				{},
				quietIO().io
			)

			expect(result).toEqual({ exitCode: 1 })
			expect(rendered(logger)).toContain(message)
			expect(rendered(logger)).not.toContain(TOKEN_SHAPED)
		})
	}

	test('refuses a list item a missing comma left behind, instead of sending it as the token', async () => {
		const requests = installFakeCloudflare()
		const stdin = new FakeStdin({ tty: true, typed: 'never-read\r' })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: 'r', flags: 'D1_READ' }, ['D1_WRITE']),
			logger as never,
			{},
			createIO(stdin).io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('Unexpected argument "D1_WRITE": it looks like a list item')
		expect(stdin.resumed).toBe(false)
		expect(requests).toEqual([])
	})
})

describe('devflare tokens: where the bootstrap token comes from', () => {
	test('reads it from standard input with --token-stdin, and does not warn', async () => {
		const requests = installFakeCloudflare({ tokens: [] })
		const { io } = createIO(new FakeStdin({ tty: false, piped: 'fake-piped-token\n' }))
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ list: true, 'token-stdin': true }, []),
			logger as never,
			{},
			io
		)

		expect(result.exitCode).toBe(0)
		expect(requests.map((r) => r.authorization)).toEqual(['Bearer fake-piped-token'])
		expect(rendered(logger)).not.toContain('passed as an argument')
	})

	test('asks for it at a hidden prompt on a terminal', async () => {
		const requests = installFakeCloudflare({ tokens: [] })
		const { io, stderr } = createIO(new FakeStdin({ tty: true, typed: 'fake-typed-token\r' }))
		const result = await runTokenCommand(
			tokensCommand({ list: true }, []),
			createLogger() as never,
			{},
			io
		)

		expect(result.exitCode).toBe(0)
		expect(stderr).toEqual(['Bootstrap token (input hidden): ', '\n'])
		expect(requests.map((r) => r.authorization)).toEqual(['Bearer fake-typed-token'])
	})

	test('stops quietly when the prompt is cancelled', async () => {
		const requests = installFakeCloudflare()
		const { io } = createIO(new FakeStdin({ tty: true, typed: '\u0003' }))
		const result = await runTokenCommand(
			tokensCommand({ list: true }, []),
			createLogger() as never,
			{},
			io
		)

		expect(result).toEqual({ exitCode: 0 })
		expect(requests).toEqual([])
	})

	test('refuses to run with no token when it cannot prompt', async () => {
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ list: true }, []),
			logger as never,
			{},
			createIO(new FakeStdin({ tty: false })).io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('No bootstrap token. Run devflare tokens in a terminal')
	})

	test('refuses an argument and --token-stdin together, and an empty pipe', async () => {
		const both = createLogger()
		expect(
			await runTokenCommand(
				tokensCommand({ list: true, 'token-stdin': true }),
				both as never,
				{},
				createIO(new FakeStdin({ tty: false, piped: 'x' })).io
			)
		).toEqual({ exitCode: 1 })
		expect(rendered(both)).toContain('Give the bootstrap token one way')

		const empty = createLogger()
		expect(
			await runTokenCommand(
				tokensCommand({ list: true, 'token-stdin': true }, []),
				empty as never,
				{},
				createIO(new FakeStdin({ tty: false, piped: '' })).io
			)
		).toEqual({ exitCode: 1 })
		expect(rendered(empty)).toContain('Standard input held no bootstrap token.')
	})

	test('needs the token name on the command line with --token-stdin, and says so before reading it', async () => {
		const requests = installFakeCloudflare()
		const stdin = new FakeStdin({ tty: false, piped: 'fake-piped-token' })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ new: true, 'token-stdin': true }, []),
			logger as never,
			{},
			createIO(stdin).io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('Name the token, e.g. --new preview')
		expect(stdin.resumed).toBe(false)
		expect(requests).toEqual([])
	})
})

describe('devflare tokens --show and --list-flags', () => {
	const storedTokens = [
		{
			id: 'tok_routine',
			name: 'devflare-routine',
			status: 'active',
			expires_on: '2027-01-31T00:00:00Z',
			condition: { request_ip: { in: ['203.0.113.7/32'] } },
			policies: [
				{
					effect: 'allow',
					resources: { [ACCOUNT_KEY]: '*' },
					permission_groups: [{ id: 'g-d1-read', name: 'D1 Read' }]
				},
				{
					effect: 'allow',
					resources: { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' },
					permission_groups: [{ id: 'g-routes-write', name: 'Workers Routes Write' }]
				}
			]
		},
		{
			id: 'tok_dashboard',
			name: 'read-only from the dashboard',
			status: 'active',
			condition: { 'request.ip': { not_in: ['198.51.100.0/24'] } },
			policies: [
				{
					effect: 'allow',
					resources: { [ACCOUNT_KEY]: '*' },
					permission_groups: [{ id: 'g-d1-read', name: 'D1 Read' }]
				}
			]
		}
	]

	test('prints each grant on its resources, the expiry and the IP filter of the token named', async () => {
		const requests = installFakeCloudflare({ tokens: storedTokens })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ show: 'routine' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 0, output: 'devflare-routine' })
		expect(
			requests
				.filter((r) => r.path.startsWith(`/accounts/${ACCOUNT_ID}/tokens/tok_`))
				.map((r) => r.path)
		).toEqual([`/accounts/${ACCOUNT_ID}/tokens/tok_routine`])
		const output = rendered(logger)
		expect(output).toMatch(/D1_READ\s+D1 Read\s+account acc_123/)
		expect(output).toMatch(
			new RegExp(`WORKERS_ROUTES_WRITE\\s+Workers Routes Write\\s+zone ${ZONE_ID}`)
		)
		expect(output).toContain('2027-01-31T00:00:00Z')
		expect(output).toContain('only from 203.0.113.7/32')
	})

	test('shows every token, dashboard-made ones too, as JSON', async () => {
		installFakeCloudflare({ tokens: storedTokens })
		const result = await runTokenCommand(
			tokensCommand({ show: true, format: 'json' }),
			createLogger() as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		const reports = JSON.parse(result.output ?? '[]')
		expect(reports.map((report: { name: string }) => report.name)).toEqual([
			'devflare-routine',
			'read-only from the dashboard'
		])
		expect(reports[1]).toEqual({
			id: 'tok_dashboard',
			name: 'read-only from the dashboard',
			status: 'active',
			expiresOn: null,
			notBefore: null,
			lastUsedOn: null,
			allowedIps: [],
			deniedIps: ['198.51.100.0/24'],
			grants: [
				{
					effect: 'allow',
					flag: 'D1_READ',
					name: 'D1 Read',
					id: 'g-d1-read',
					resources: ['account acc_123']
				}
			]
		})
	})

	test('says so when no token has the name', async () => {
		installFakeCloudflare({ tokens: storedTokens })
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ show: 'missing' }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result).toEqual({ exitCode: 1 })
		expect(rendered(logger)).toContain('No token named missing or devflare-missing was found.')
	})

	test('lists every flag the account offers, with what it applies to', async () => {
		installFakeCloudflare()
		const logger = createLogger()
		const result = await runTokenCommand(
			tokensCommand({ 'list-flags': true }),
			logger as never,
			{},
			quietIO().io
		)

		expect(result.exitCode).toBe(0)
		expect(result.output?.split('\n')).toEqual([
			'ACCOUNT_API_TOKENS_WRITE',
			'D1_READ',
			'D1_WRITE',
			'INDIVIDUAL_WORKERS_EDITOR',
			'WORKERS_ROUTES_WRITE',
			'WORKERS_SCRIPTS_WRITE'
		])
		expect(rendered(logger)).toMatch(
			/INDIVIDUAL_WORKERS_EDITOR\s+Individual Workers Editor\s+single Workers/
		)
	})
})
