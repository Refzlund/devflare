// =============================================================================
// Shared fixture for the durable_object container integration tests
// =============================================================================
// One Durable Object, `Builder`, starts a Node container under a chosen intercept
// set and asks it to fetch URLs; `OutboundHandler` is the intercept target. The
// test-context test drives it over RPC and the dev-server test over fetch, so
// both read the same container behaviour.
// =============================================================================

import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { join } from 'pathe'
import { getContainerSkipReason } from '../../../src/test'

/** Building the image and starting the container can take minutes on a cold runner. */
export const CONTAINER_TEST_TIMEOUT_MS = 300_000

/**
 * Why the engine-backed tests cannot run here, or `null` when they can.
 *
 * @returns The reason, for `describe.skipIf`.
 * @throws When `DEVFLARE_CONTAINER_TESTS_REQUIRED=1` and they cannot run: the
 *   CI lane that exists to run them sets it, so a missing engine fails that
 *   lane instead of reading as a green skip.
 */
export async function resolveContainerTestSkipReason(): Promise<string | null> {
	const engine =
		(process.env.DEVFLARE_CONTAINER_ENGINE as 'docker' | 'podman' | undefined) ?? 'auto'
	const reason =
		process.platform === 'win32'
			? 'workerd cannot reach a container engine on Windows; run this inside WSL.'
			: await getContainerSkipReason({ engine })

	if (reason && process.env.DEVFLARE_CONTAINER_TESTS_REQUIRED === '1') {
		throw new Error(`durable_object container test is required but cannot run: ${reason}`)
	}
	if (reason) {
		console.warn(`[devflare] skipping durable_object container integration test: ${reason}`)
	}
	return reason
}

/** The `containers` entry and migration both fixtures declare. */
export const builderContainerConfig = {
	containers: [
		{
			className: 'Builder',
			schedulingPolicy: 'durable_object',
			images: { base: { dockerfile: './container/Dockerfile' } }
		}
	],
	migrations: [{ tag: 'v1', new_sqlite_classes: ['Builder'] }]
} as const

/** The intercept target: answers with what it received. */
const outboundHandlerSource = String.raw`
export class OutboundHandler extends WorkerEntrypoint {
	fetch(request) {
		const url = new URL(request.url)
		return new Response('intercepted ' + request.method + ' ' + url.protocol + '//' + url.host + url.pathname)
	}
}
`

/**
 * The `images()` and `probe(mode, urls)` methods. `probe` registers one
 * intercept set, starts the container (with the Internet on only for `open`),
 * asks it to fetch each URL, and destroys it.
 */
const builderMethodsSource = String.raw`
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
	}`

/**
 * The Durable Object module.
 *
 * @param extraMethods - Methods added to `Builder`, such as a fetch entry.
 * @returns Source for `cloudflare:workers` with both classes exported.
 */
export function durableObjectModuleSource(extraMethods = ''): string {
	return [
		"import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'",
		outboundHandlerSource,
		'export class Builder extends DurableObject {',
		builderMethodsSource,
		extraMethods,
		'}',
		''
	].join('\n')
}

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
 * Write the container image's files into `<projectDir>/container`.
 *
 * @param projectDir - The fixture project.
 */
export async function writeContainerImage(projectDir: string): Promise<void> {
	await mkdir(join(projectDir, 'container'), { recursive: true })
	await writeFile(join(projectDir, 'container', 'server.mjs'), containerServerSource)
	await writeFile(
		join(projectDir, 'container', 'Dockerfile'),
		[
			'FROM node:22-alpine',
			'COPY server.mjs /app/server.mjs',
			'CMD ["node", "/app/server.mjs"]',
			''
		].join('\n')
	)
}

/**
 * How a request the network refused reads from inside the container: a DNS
 * lookup that fails or times out, or a connection nobody answers. Anything else
 * (a TLS error, a crashed probe) would not prove the request was blocked.
 */
export const NETWORK_REFUSAL =
	/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|timed out/

/** One probe result, as the container reports it. */
export interface ProbeResult {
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

/** The referenced builder worker's name. */
export const REFERENCED_BUILDER_NAME = 'container-builder'

/** The named entrypoint a service binding to the referenced builder targets. */
export const REFERENCED_BUILDER_ENTRYPOINT = 'BuilderEntrypoint'

/**
 * The referenced builder's RPC surface: it forwards to its own
 * container-backed Durable Object, the way the plan's server builder does.
 */
const referencedBuilderEntrypointSource = String.raw`
import { WorkerEntrypoint } from 'cloudflare:workers'

export class BuilderEntrypoint extends WorkerEntrypoint {
	images() {
		return this.env.BUILDER.getByName('images').images()
	}

	probe(mode, urls) {
		return this.env.BUILDER.getByName(mode).probe(mode, urls)
	}
}
`

/**
 * Write a builder worker that the test's own config only references: its
 * config, its named entrypoint, its container-backed Durable Object and its
 * image, under `<projectDir>/builder`.
 *
 * @param projectDir - The referencing project.
 * @returns The builder's directory, which its image tags are derived from.
 */
export async function writeReferencedBuilder(projectDir: string): Promise<string> {
	const builderDir = join(projectDir, 'builder')
	await mkdir(join(builderDir, 'src'), { recursive: true })
	await writeFile(
		join(builderDir, 'devflare.config.ts'),
		`export default ${JSON.stringify(
			{
				name: REFERENCED_BUILDER_NAME,
				compatibilityDate: '2026-09-29',
				files: { fetch: false, entrypoints: 'src/ep.*.ts', durableObjects: 'src/do.*.ts' },
				bindings: { durableObjects: { BUILDER: 'Builder' } },
				...builderContainerConfig
			},
			null,
			'\t'
		)}\n`
	)
	await writeFile(join(builderDir, 'src', 'ep.builder.ts'), referencedBuilderEntrypointSource)
	await writeFile(join(builderDir, 'src', 'do.builder.ts'), durableObjectModuleSource())
	await writeContainerImage(builderDir)
	return builderDir
}

/**
 * The lines a referencing config starts with: devflare's `ref()`, imported
 * from source, and a `builder` ref to the config writeReferencedBuilder wrote.
 *
 * @returns Source declaring `builder`, for `builder.worker(...)` or `builder.BUILDER`.
 */
export function referencedBuilderPrelude(): string {
	const refModule = pathToFileURL(join(import.meta.dirname, '../../../src/config/ref.ts')).href
	return [
		`import { ref } from '${refModule}'`,
		"const builder = ref(() => import('./builder/devflare.config.ts'))",
		''
	].join('\n')
}
