// =============================================================================
// A SQLite-backed Durable Object runs SQL under createTestContext()
// =============================================================================
// Miniflare hides `ctx.storage.sql` unless a namespace asks for SQLite-backed
// storage, and devflare used to ask only for a container-attached class, so a
// class listed in `new_sqlite_classes` had SQL once deployed and none in its
// tests. These cases grade the harness against the migrations: listed classes
// (native RPC or behind the generated wrapper, and one renamed since) run SQL
// and one-transaction writes; a `new_classes` one keeps SQL hidden.
// =============================================================================

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { env } from '../../../src'
import { createTestContext } from '../../../src/test'
import {
	SQLITE_BACKED_PROBE,
	SQLITE_FIXTURE_BINDINGS,
	SQLITE_FIXTURE_MIGRATIONS,
	SQLITE_FIXTURE_MODULE,
	type StorageProbe
} from '../helpers/sqlite-durable-object.fixture'

const tempDirs: string[] = []

/** What workerd answers when a class's SQL API is hidden. */
const SQL_HIDDEN = 'SQL is not enabled for this Durable Object class'

/** The fixture's bindings, as the test reaches them. */
type ProbeBindings = Record<
	keyof typeof SQLITE_FIXTURE_BINDINGS,
	{ getByName(name: string): { probe(): Promise<StorageProbe> } }
> & { dispose(): Promise<void> }

/** Write a project whose four Durable Objects are the fixture's. */
async function createSqliteProject(): Promise<string> {
	const projectDir = await mkdtemp(join(tmpdir(), 'devflare-sqlite-do-'))
	tempDirs.push(projectDir)

	await mkdir(join(projectDir, 'src'), { recursive: true })
	await writeFile(
		join(projectDir, 'package.json'),
		JSON.stringify({ name: 'sqlite-do-project', private: true, type: 'module' }, null, 2)
	)
	await writeFile(
		join(projectDir, 'devflare.config.ts'),
		`export default ${JSON.stringify(
			{
				name: 'sqlite-do-project',
				compatibilityDate: '2026-03-17',
				bindings: { durableObjects: SQLITE_FIXTURE_BINDINGS },
				migrations: SQLITE_FIXTURE_MIGRATIONS
			},
			null,
			'\t'
		)}\n`
	)
	await writeFile(join(projectDir, 'src', 'do.stores.ts'), SQLITE_FIXTURE_MODULE)

	return projectDir
}

describe('SQLite-backed Durable Objects under createTestContext', () => {
	let bindings: ProbeBindings

	beforeAll(async () => {
		const projectDir = await createSqliteProject()
		await createTestContext(join(projectDir, 'devflare.config.ts'))
		bindings = env as unknown as ProbeBindings
	}, 60_000)

	afterAll(async () => {
		await bindings?.dispose()
		for (const tempDir of tempDirs) {
			await rm(tempDir, { recursive: true, force: true })
		}
	})

	test('a new_sqlite_classes class runs sql.exec and transactionSync, and a throw rolls back', async () => {
		expect(await bindings.SQL_STORE.getByName('main').probe()).toEqual(SQLITE_BACKED_PROBE)
	})

	test('so does a plain class the harness runs behind its generated RPC wrapper', async () => {
		expect(await bindings.PLAIN_STORE.getByName('main').probe()).toEqual(SQLITE_BACKED_PROBE)
	})

	test('a SQLite class renamed by a later migration keeps SQL under its new name', async () => {
		expect(await bindings.HALL.getByName('main').probe()).toEqual(SQLITE_BACKED_PROBE)
	})

	test('a new_classes class still has its SQL hidden, as on a key-value namespace', async () => {
		const probe = await bindings.KV_STORE.getByName('main').probe()

		console.log('[sqlite durable objects] new_classes probe:', JSON.stringify(probe))
		expect(probe.sql).toMatchObject({ ok: false, error: expect.stringContaining(SQL_HIDDEN) })
		expect(probe.committed).toMatchObject({ ok: false, error: expect.stringContaining(SQL_HIDDEN) })
	})
})
