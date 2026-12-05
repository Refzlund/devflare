// =============================================================================
// A SQLite-backed Durable Object runs SQL under `devflare dev`
// =============================================================================
// The dev server hosts each Durable Object in a `do-<binding>` worker of its
// own and reaches it from the gateway through `scriptName`, a different shape
// from createTestContext(), so it is graded on its own: the classes a config's
// migrations leave SQLite-backed run SQL and one-transaction writes, and a
// `new_classes` one keeps SQL hidden, as each does once deployed.
//
// → NOTE: the fixture's PlainStore is left unbound here. `devflare dev`
//   discovers only classes that extend DurableObject, so a plain class cannot
//   be bound under it at all, SQLite or not.
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createDevServer, type DevServer } from '../../../src/dev-server'
import { cleanupTempDirs, getAvailablePort } from '../helpers/built-devflare.helpers'
import {
	SQLITE_BACKED_PROBE,
	SQLITE_FIXTURE_BINDINGS,
	SQLITE_FIXTURE_MIGRATIONS,
	SQLITE_FIXTURE_MODULE,
	type StorageProbe
} from '../helpers/sqlite-durable-object.fixture'
import { createProject } from './worker-only-multi-surface.helpers'

const tempDirs: string[] = []

/** The fixture's bindings `devflare dev` can serve: every class extending DurableObject. */
const { PLAIN_STORE: _plainStore, ...DEV_BINDINGS } = SQLITE_FIXTURE_BINDINGS
const HOOK_TIMEOUT_MS = 120_000

/** What workerd answers when a class's SQL API is hidden. */
const SQL_HIDDEN = 'SQL is not enabled for this Durable Object class'

describe('SQLite-backed Durable Objects under devflare dev', () => {
	let devServer: DevServer | null = null
	let workerUrl = ''

	beforeAll(async () => {
		const port = await getAvailablePort()
		workerUrl = `http://127.0.0.1:${port}`
		const projectDir = await createProject(tempDirs, {
			prefix: 'devflare-sqlite-do-dev-',
			config: `export default ${JSON.stringify(
				{
					name: 'sqlite-do-dev',
					compatibilityDate: '2026-03-17',
					files: { fetch: 'src/fetch.ts', durableObjects: 'src/do.*.ts' },
					bindings: { durableObjects: DEV_BINDINGS },
					migrations: SQLITE_FIXTURE_MIGRATIONS
				},
				null,
				'\t'
			)}`,
			files: {
				'src/fetch.ts': `
export async function fetch({ request, env }) {
	const binding = new URL(request.url).searchParams.get('binding')
	const namespace = env[binding]
	return namespace.get(namespace.idFromName('main')).fetch(request)
}
`.trim(),
				'src/do.stores.ts': SQLITE_FIXTURE_MODULE
			}
		})

		devServer = createDevServer({
			cwd: projectDir,
			miniflarePort: port,
			enableVite: false,
			persist: false
		})
		await devServer.start()
	}, HOOK_TIMEOUT_MS)

	afterAll(async () => {
		if (devServer) await devServer.stop()
		await cleanupTempDirs(tempDirs)
	}, HOOK_TIMEOUT_MS)

	/** Probe one binding's object through the dev server's gateway. */
	async function probe(binding: keyof typeof DEV_BINDINGS): Promise<StorageProbe> {
		const response = await fetch(`${workerUrl}/probe?binding=${binding}`)
		expect(response.status).toBe(200)
		return (await response.json()) as StorageProbe
	}

	test('a new_sqlite_classes class runs sql.exec and transactionSync, and a throw rolls back', async () => {
		expect(await probe('SQL_STORE')).toEqual(SQLITE_BACKED_PROBE)
	})

	test('a SQLite class renamed by a later migration keeps SQL under its new name', async () => {
		expect(await probe('HALL')).toEqual(SQLITE_BACKED_PROBE)
	})

	test('a new_classes class still has its SQL hidden', async () => {
		const result = await probe('KV_STORE')

		expect(result.sql).toMatchObject({ ok: false, error: expect.stringContaining(SQL_HIDDEN) })
		expect(result.committed).toMatchObject({
			ok: false,
			error: expect.stringContaining(SQL_HIDDEN)
		})
	})
})
