// =============================================================================
// SQLite-backed Durable Objects — a fixture shared by createTestContext and
// `devflare dev`
// =============================================================================
// Four classes, one module. Each answers the same storage probe, so a test can
// read, per class, whether `ctx.storage.sql` and `ctx.storage.transactionSync`
// work, whether a throwing transaction rolls back, and whether the key-value
// API still works on the same storage.
//
// → NOTE: `transactionSync` alone works on a key-value namespace too; only SQL
//   is hidden there. `committed` and `rolledBack` are what grade a transaction.
//
//   SqlStore   — `new_sqlite_classes`, extends DurableObject (native RPC)
//   PlainStore — `new_sqlite_classes`, a plain class (createTestContext runs it
//                behind a generated `__Devflare…RpcWrapper`)
//   Hall       — introduced as `Room` in `new_sqlite_classes`, then renamed
//   KvStore    — `new_classes`, so its SQL stays hidden, as once deployed
// =============================================================================

/** One probed operation: its value, or the message it threw. */
export type ProbeOutcome = { ok: true; value: unknown } | { ok: false; error: string }

/** What a class's storage probe answers. */
export interface StorageProbe {
	/** `ctx.storage.sql.exec('SELECT 1 …')`. */
	sql: ProbeOutcome
	/** `ctx.storage.transactionSync` with a callback that touches no SQL. */
	transactionSync: ProbeOutcome
	/** Rows after two inserts committed in one `transactionSync`. */
	committed: ProbeOutcome
	/** Rows after a `transactionSync` that inserted, then threw. */
	rolledBack: ProbeOutcome
	/** The key-value API on the same storage: a value put, then read back. */
	keyValue: ProbeOutcome
}

/** The four Durable Object bindings, and the class each serves. */
export const SQLITE_FIXTURE_BINDINGS = {
	SQL_STORE: 'SqlStore',
	PLAIN_STORE: 'PlainStore',
	HALL: 'Hall',
	KV_STORE: 'KvStore'
} as const

/** The migrations that make three of the four classes SQLite-backed. */
export const SQLITE_FIXTURE_MIGRATIONS = [
	{ tag: 'v1', new_classes: ['KvStore'], new_sqlite_classes: ['SqlStore', 'PlainStore', 'Room'] },
	{ tag: 'v2', renamed_classes: [{ from: 'Room', to: 'Hall' }] }
]

/**
 * The module defining the four classes. Every class answers `probe()` over RPC
 * and `fetch()` with the same probe as JSON.
 */
export const SQLITE_FIXTURE_MODULE = `
import { DurableObject } from 'cloudflare:workers'

function outcome(run) {
	try {
		return { ok: true, value: run() }
	} catch (error) {
		return { ok: false, error: String(error && error.message ? error.message : error) }
	}
}

function probeStorage(storage) {
	return {
		sql: outcome(() => storage.sql.exec('SELECT 1 AS one').one().one),
		transactionSync: outcome(() => storage.transactionSync(() => 'committed')),
		committed: outcome(() => {
			storage.sql.exec('CREATE TABLE IF NOT EXISTS notes (body TEXT)')
			storage.transactionSync(() => {
				storage.sql.exec('INSERT INTO notes (body) VALUES (?)', 'first')
				storage.sql.exec('INSERT INTO notes (body) VALUES (?)', 'second')
			})
			return storage.sql.exec('SELECT count(*) AS n FROM notes').one().n
		}),
		rolledBack: outcome(() => {
			storage.sql.exec('CREATE TABLE IF NOT EXISTS drafts (body TEXT)')
			try {
				storage.transactionSync(() => {
					storage.sql.exec('INSERT INTO drafts (body) VALUES (?)', 'discarded')
					throw new Error('abort the transaction')
				})
			} catch (error) {
				if (!String(error && error.message).includes('abort the transaction')) throw error
			}
			return storage.sql.exec('SELECT count(*) AS n FROM drafts').one().n
		})
	}
}

async function probeStorageWithKeyValue(storage) {
	const probe = probeStorage(storage)
	try {
		await storage.put('greeting', 'hello')
		probe.keyValue = { ok: true, value: await storage.get('greeting') }
	} catch (error) {
		probe.keyValue = { ok: false, error: String(error && error.message ? error.message : error) }
	}
	return probe
}

export class SqlStore extends DurableObject {
	probe() {
		return probeStorageWithKeyValue(this.ctx.storage)
	}
	async fetch() {
		return Response.json(await this.probe())
	}
}

export class Hall extends DurableObject {
	probe() {
		return probeStorageWithKeyValue(this.ctx.storage)
	}
	async fetch() {
		return Response.json(await this.probe())
	}
}

export class KvStore extends DurableObject {
	probe() {
		return probeStorageWithKeyValue(this.ctx.storage)
	}
	async fetch() {
		return Response.json(await this.probe())
	}
}

export class PlainStore {
	constructor(state) {
		this.storage = state.storage
	}
	probe() {
		return probeStorageWithKeyValue(this.storage)
	}
	async fetch() {
		return Response.json(await this.probe())
	}
}
`.trim()

/** A probe of a SQLite-backed class: SQL works, two writes commit, a throw rolls back. */
export const SQLITE_BACKED_PROBE = {
	sql: { ok: true, value: 1 },
	transactionSync: { ok: true, value: 'committed' },
	committed: { ok: true, value: 2 },
	rolledBack: { ok: true, value: 0 },
	keyValue: { ok: true, value: 'hello' }
} satisfies StorageProbe
