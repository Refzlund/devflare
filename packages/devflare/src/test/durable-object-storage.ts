/*
	──────────────────────────────────────────────
	   Local storage backend of Durable Objects
	──────────────────────────────────────────────
	Decides which Durable Object classes run on SQLite-backed storage locally,
	so `ctx.storage.sql` and `ctx.storage.transactionSync` work under
	createTestContext() and `devflare dev` exactly where they work once
	deployed: for the classes a config's migrations introduce through
	`new_sqlite_classes`.

	→ KEY: workerd backs every Durable Object with SQLite, but Miniflare hides
	  the SQL API unless a namespace carries `useSQLite: true` (its `enableSql`).
	  Before this module, devflare set that flag only for a container-attached
	  class, so every other SQLite-backed class had its SQL hidden locally while
	  the deploy (which copies `new_sqlite_classes` into the Wrangler config)
	  had it on.
	→ GOTCHA: the migrations are replayed in order, and within one migration
	  `deleted_classes`, then `renamed_classes`, then `new_classes`, then
	  `new_sqlite_classes` — Miniflare's own order
	  (`getDurableObjectClassNameToUseSQLiteMap`), which is private to it. A
	  renamed SQLite class keeps SQL under its new name, as it does once deployed.
	→ NOTE: unlike Miniflare, an inconsistent migration list does not throw
	  here. Such a config booted locally before this module existed, and
	  Cloudflare is the validator that refuses it at deploy. Locally:
	  - renaming or deleting a class no earlier migration introduced changes
	    nothing, so the class it names is not SQLite-backed;
	  - introducing a class that already exists keeps its FIRST backend. A class
	    deployed as key-value stays key-value whatever a later migration says
	    (the backend is fixed when a class is introduced), so tests see what
	    production does, rather than SQL that fails at deploy.
*/

import type { DevflareConfig } from '../config'
import type { MiniflareDurableObjectEntry } from './durable-object-containers'

/** The migration fields that decide a class's storage backend. */
type StorageMigration = Pick<
	NonNullable<DevflareConfig['migrations']>[number],
	'deleted_classes' | 'renamed_classes' | 'new_classes' | 'new_sqlite_classes'
>

/**
 * The Durable Object classes a migration list leaves SQLite-backed. Pure.
 *
 * @param migrations - A config's `migrations`, in the order they are applied;
 *   absent or empty means no class is SQLite-backed.
 * @returns The class names whose final storage is SQLite, after every rename
 *   and deletion is applied.
 * @example
 * sqliteDurableObjectClassNames([
 *   { tag: 'v1', new_sqlite_classes: ['Room'] },
 *   { tag: 'v2', renamed_classes: [{ from: 'Room', to: 'Hall' }] }
 * ]) // Set { 'Hall' }
 */
export function sqliteDurableObjectClassNames(
	migrations: readonly StorageMigration[] | undefined
): ReadonlySet<string> {
	const useSqliteByClassName = new Map<string, boolean>()
	for (const migration of migrations ?? []) {
		applyStorageMigration(useSqliteByClassName, migration)
	}

	return new Set(
		[...useSqliteByClassName].filter(([, useSqlite]) => useSqlite).map(([className]) => className)
	)
}

/**
 * Apply one migration to the storage backend known for each class, in
 * Miniflare's order: deletions, renames, `new_classes`, `new_sqlite_classes`.
 * A class introduced again keeps the backend it was first introduced with.
 *
 * Side effect: mutates `useSqliteByClassName`.
 *
 * @param useSqliteByClassName - Class name → whether it is SQLite-backed, so far.
 * @param migration - The next migration in the list.
 */
function applyStorageMigration(
	useSqliteByClassName: Map<string, boolean>,
	migration: StorageMigration
): void {
	for (const deletedClass of migration.deleted_classes ?? []) {
		useSqliteByClassName.delete(deletedClass)
	}

	for (const { from, to } of migration.renamed_classes ?? []) {
		const useSqlite = useSqliteByClassName.get(from)
		useSqliteByClassName.delete(from)
		if (useSqlite !== undefined) useSqliteByClassName.set(to, useSqlite)
	}

	// A class that already exists keeps its backend; see the NOTE above.
	for (const newClass of migration.new_classes ?? []) {
		if (!useSqliteByClassName.has(newClass)) useSqliteByClassName.set(newClass, false)
	}

	for (const newClass of migration.new_sqlite_classes ?? []) {
		if (!useSqliteByClassName.has(newClass)) useSqliteByClassName.set(newClass, true)
	}
}

/**
 * Turn on SQLite-backed storage for the namespaces whose configured class is
 * SQLite-backed. Pure: returns a new map and leaves the input alone.
 *
 * Only a namespace a worker DEFINES reaches Miniflare's storage choice; one that
 * points at another worker through `scriptName` is passed through untouched by
 * Miniflare whatever it carries, so callers mark the defining worker's map.
 *
 * @param durableObjects - Miniflare namespaces keyed by binding name.
 * @param bindingClassNames - The configured class behind each binding name. A
 *   namespace may run a generated wrapper class (`__Devflare…RpcWrapper`), so
 *   the configured class is what decides, not the runtime one.
 * @param sqliteClassNames - The configured classes that are SQLite-backed, from
 *   {@link sqliteDurableObjectClassNames}.
 * @returns The namespaces, each SQLite-backed one in object form carrying
 *   `useSQLite: true`; every other entry exactly as given.
 */
export function markSqliteDurableObjects(
	durableObjects: Record<string, MiniflareDurableObjectEntry>,
	bindingClassNames: ReadonlyMap<string, string>,
	sqliteClassNames: ReadonlySet<string>
): Record<string, MiniflareDurableObjectEntry> {
	const result: Record<string, MiniflareDurableObjectEntry> = {}

	for (const [bindingName, entry] of Object.entries(durableObjects)) {
		const configuredClassName = bindingClassNames.get(bindingName)
		const isSqliteBacked =
			configuredClassName !== undefined && sqliteClassNames.has(configuredClassName)
		if (!isSqliteBacked) {
			result[bindingName] = entry
			continue
		}

		const objectEntry = typeof entry === 'string' ? { className: entry } : entry
		result[bindingName] = { ...objectEntry, useSQLite: true }
	}

	return result
}
