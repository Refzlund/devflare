// =============================================================================
// A durable_object scheduling-policy container, end to end on a real engine
// =============================================================================
// One project defines a container with `schedulingPolicy: 'durable_object'`.
// The test compiles it to Wrangler's shape, then starts it through
// `createTestContext()`: devflare builds the named image with Docker or Podman
// and attaches it to the Durable Object in Miniflare, and the object drives the
// container through `ctx.container` — `images`, `start({ enableInternet: false })`,
// and the outbound intercepts, which must reach the Worker's `WorkerEntrypoint`.
//
// → Needs DEVFLARE_CONTAINER_TESTS=1, a reachable engine, Linux or macOS (workerd
//   cannot reach a Windows named pipe), and network access to build the image
//   and pull Miniflare's egress interceptor. Without them it is reported as a
//   skip, never as a pass.
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { env } from '../../../src'
import { compileConfig } from '../../../src/config/compiler'
import { brandAsLocalConfig } from '../../../src/config/resolve-phased'
import { configSchema, type DevflareConfig } from '../../../src/config/schema'
import { createTestContext, getContainerSkipReason } from '../../../src/test'
import { localContainerImageTag } from '../../../src/test/durable-object-containers'

/** Building the image and starting the container can take minutes on a cold runner. */
const CONTAINER_TEST_TIMEOUT_MS = 300_000

const engine = (process.env.DEVFLARE_CONTAINER_ENGINE as 'docker' | 'podman' | undefined) ?? 'auto'
const skipReason =
	process.platform === 'win32'
		? 'workerd cannot reach a container engine on Windows; run this inside WSL.'
		: await getContainerSkipReason({ engine })

if (skipReason && process.env.DEVFLARE_CONTAINER_TESTS_REQUIRED === '1') {
	// The CI lane that exists to run this test sets the flag, so a missing
	// engine there fails the lane instead of reading as a green skip.
	throw new Error(`durable_object container test is required but cannot run: ${skipReason}`)
}
if (skipReason) {
	console.warn(`[devflare] skipping durable_object container integration test: ${skipReason}`)
}

/** The devflare config the fixture project carries, as a plain object. */
const projectConfig = {
	name: 'durable-object-container-fixture',
	compatibilityDate: '2026-09-29',
	files: { durableObjects: 'src/do.*.ts' },
	bindings: { durableObjects: { BUILDER: 'Builder' } },
	containers: [
		{
			className: 'Builder',
			schedulingPolicy: 'durable_object',
			images: { base: { dockerfile: './container/Dockerfile' } }
		}
	],
	migrations: [{ tag: 'v1', new_sqlite_classes: ['Builder'] }]
} as const

/**
 * The Durable Object and its outbound handler. `probe` starts a container
 * under one intercept set, asks it to fetch each URL, and reports what the
 * container saw.
 */
const durableObjectSource = String.raw`
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'

export class OutboundHandler extends WorkerEntrypoint {
	fetch(request) {
		const url = new URL(request.url)
		return new Response('intercepted ' + request.method + ' ' + url.protocol + '//' + url.host + url.pathname)
	}
}

export class Builder extends DurableObject {
	images() {
		return { ...this.ctx.container.images }
	}

	async probe(mode, urls) {
		const container = this.ctx.container
		const handler = this.ctx.exports.OutboundHandler
		if (mode === 'named') {
			await container.interceptOutboundHttp('named.devflare.test', handler)
			await container.interceptOutboundHttps('secure.devflare.test', handler)
		}
		if (mode === 'catch-all') {
			await container.interceptAllOutboundHttp(handler)
			await container.interceptOutboundHttps('*', handler)
		}

		container.start({ image: container.images.base, enableInternet: mode === 'open' })
		try {
			const port = container.getTcpPort(8080)
			const deadline = Date.now() + 120000
			for (;;) {
				try {
					const health = await port.fetch('http://container/health')
					if (health.ok) break
				} catch (error) {
					if (Date.now() > deadline) throw error
				}
				await new Promise((resolve) => setTimeout(resolve, 250))
			}

			const results = []
			for (const url of urls) {
				const response = await port.fetch('http://container/probe?url=' + encodeURIComponent(url))
				results.push({ url, ...(await response.json()) })
			}
			return results
		} finally {
			await container.destroy()
		}
	}
}
`

/** A Node server inside the container that fetches a URL on request. */
const containerServerSource = String.raw`
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { readFileSync } from 'node:fs'

const CA_PATH = '/etc/cloudflare/certs/cloudflare-containers-ca.crt'

function fetchOnce(target) {
	return new Promise((resolve) => {
		const url = new URL(target)
		const client = url.protocol === 'https:' ? https : http
		let ca
		// Trust the intercept CA when it is mounted, beside the system roots, so a
		// failure below is always the network's answer, never a missing file.
		if (url.protocol === 'https:') {
			try { ca = [...tls.rootCertificates, readFileSync(CA_PATH, 'utf8')] } catch { ca = undefined }
		}
		const request = client.get(url, { timeout: 8000, ca }, (response) => {
			let body = ''
			response.setEncoding('utf8')
			response.on('data', (chunk) => { body += chunk })
			response.on('end', () => resolve({ ok: true, status: response.statusCode, body }))
		})
		request.on('timeout', () => request.destroy(new Error('timed out')))
		request.on('error', (error) => resolve({ ok: false, error: String(error.code ?? error.message) }))
	})
}

http.createServer(async (request, response) => {
	const url = new URL(request.url, 'http://localhost')
	if (url.pathname === '/health') {
		response.end('ok')
		return
	}
	const result = await fetchOnce(url.searchParams.get('url'))
	response.setHeader('content-type', 'application/json')
	response.end(JSON.stringify(result))
}).listen(8080, '0.0.0.0')
`

/**
 * How a request the network refused reads from inside the container: a DNS
 * lookup that fails or times out, or a connection nobody answers. Anything else
 * (a TLS error, a crashed probe) would not prove the request was blocked.
 */
const NETWORK_REFUSAL =
	/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|timed out/

/** One probe result, as the container reports it. */
interface ProbeResult {
	/** The URL the container fetched. */
	url: string
	/** Whether a response came back at all. */
	ok: boolean
	/** Its status, when one came back. */
	status?: number
	/** Its body, when one came back. */
	body?: string
	/** Why nothing came back. */
	error?: string
}

/** The Durable Object stub the test drives. */
interface BuilderStub {
	images(): Promise<Record<string, string>>
	probe(mode: 'open' | 'none' | 'named' | 'catch-all', urls: string[]): Promise<ProbeResult[]>
}

let projectDir = ''

/** Write the fixture project, Dockerfile included, into a fresh temp directory. */
async function writeProject(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'devflare-do-container-'))
	await mkdir(join(dir, 'src'), { recursive: true })
	await mkdir(join(dir, 'container'), { recursive: true })
	await writeFile(
		join(dir, 'devflare.config.ts'),
		`export default ${JSON.stringify(projectConfig, null, '\t')}\n`
	)
	await writeFile(join(dir, 'src', 'do.builder.ts'), durableObjectSource)
	await writeFile(join(dir, 'container', 'server.mjs'), containerServerSource)
	await writeFile(
		join(dir, 'container', 'Dockerfile'),
		[
			'FROM node:22-alpine',
			'COPY server.mjs /app/server.mjs',
			'CMD ["node", "/app/server.mjs"]',
			''
		].join('\n')
	)
	return dir
}

/** The Durable Object behind `env.BUILDER`, by name. */
function builder(name: string): BuilderStub {
	const namespace = (env as unknown as Record<string, { getByName(name: string): BuilderStub }>)
		.BUILDER
	return namespace.getByName(name)
}

describe.skipIf(skipReason !== null)('durable_object container through createTestContext', () => {
	beforeAll(async () => {
		if (skipReason !== null) return
		projectDir = await writeProject()
		await createTestContext(join(projectDir, 'devflare.config.ts'))
	}, CONTAINER_TEST_TIMEOUT_MS)

	afterAll(async () => {
		if (skipReason !== null) return
		await env.dispose()
		if (projectDir) await rm(projectDir, { recursive: true, force: true })
	})

	test('compiles to Wrangler durable_object shape', () => {
		const config = brandAsLocalConfig(configSchema.parse(projectConfig) as DevflareConfig)
		expect(compileConfig(config).containers).toEqual([
			{
				class_name: 'Builder',
				scheduling_policy: 'durable_object',
				images: { base: { dockerfile: './container/Dockerfile' } }
			}
		])
	})

	test('ctx.container.images names the image devflare built', async () => {
		expect(await builder('images').images()).toEqual({
			base: localContainerImageTag(projectDir, 'Builder', 'base')
		})
	})

	test(
		'control: with enableInternet: true the same container reaches the Internet',
		async () => {
			const results = await builder('open').probe('open', ['http://example.com/'])

			console.log('[durable_object container] open:', JSON.stringify(results))
			expect(results[0]).toMatchObject({ ok: true, status: 200 })
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'enableInternet: false holds: with no intercept, no request leaves the container',
		async () => {
			const results = await builder('none').probe('none', [
				'http://example.com/',
				'https://example.com/'
			])

			console.log('[durable_object container] blocked:', JSON.stringify(results))
			for (const result of results) {
				expect(result.ok).toBe(false)
				expect(result.error).toMatch(NETWORK_REFUSAL)
			}
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'interceptOutboundHttp and interceptOutboundHttps reach the Worker; other hosts stay blocked',
		async () => {
			const results = await builder('named').probe('named', [
				'http://named.devflare.test/a',
				'https://secure.devflare.test/b',
				'http://example.com/'
			])

			expect(results[0]).toMatchObject({
				ok: true,
				status: 200,
				body: 'intercepted GET http://named.devflare.test/a'
			})
			expect(results[1]).toMatchObject({
				ok: true,
				status: 200,
				body: 'intercepted GET https://secure.devflare.test/b'
			})
			console.log('[durable_object container] named:', JSON.stringify(results))
			expect(results[2]).toMatchObject({ ok: false })
			expect(results[2].error).toMatch(NETWORK_REFUSAL)
		},
		CONTAINER_TEST_TIMEOUT_MS
	)

	test(
		'interceptAllOutboundHttp and interceptOutboundHttps("*") catch every host',
		async () => {
			const results = await builder('catch-all').probe('catch-all', [
				'http://anything.example/c',
				'https://anything.example/d'
			])

			expect(results.map((result) => result.body)).toEqual([
				'intercepted GET http://anything.example/c',
				'intercepted GET https://anything.example/d'
			])
		},
		CONTAINER_TEST_TIMEOUT_MS
	)
})
