import { describe, expect, test } from 'bun:test'
import {
	markSqliteDurableObjects,
	sqliteDurableObjectClassNames
} from '../../../src/test/durable-object-storage'

describe('sqliteDurableObjectClassNames', () => {
	test('names the classes new_sqlite_classes introduces, and no new_classes one', () => {
		expect(
			sqliteDurableObjectClassNames([
				{ new_classes: ['DocRoom'] },
				{ new_sqlite_classes: ['ActorInbox'] }
			])
		).toEqual(new Set(['ActorInbox']))
	})

	test('is empty without migrations', () => {
		expect(sqliteDurableObjectClassNames(undefined)).toEqual(new Set())
		expect(sqliteDurableObjectClassNames([])).toEqual(new Set())
	})

	test('a renamed SQLite class keeps SQLite under its new name only', () => {
		expect(
			sqliteDurableObjectClassNames([
				{ new_sqlite_classes: ['Room'] },
				{ renamed_classes: [{ from: 'Room', to: 'Hall' }] }
			])
		).toEqual(new Set(['Hall']))
	})

	test('a renamed key-value class stays key-value', () => {
		expect(
			sqliteDurableObjectClassNames([
				{ new_classes: ['Room'] },
				{ renamed_classes: [{ from: 'Room', to: 'Hall' }] }
			])
		).toEqual(new Set())
	})

	test('renames apply before new classes in the same migration, as in Miniflare', () => {
		// The old name is free again once renamed, so the same migration may
		// introduce a key-value class under it.
		expect(
			sqliteDurableObjectClassNames([
				{ new_sqlite_classes: ['Room'] },
				{ renamed_classes: [{ from: 'Room', to: 'Hall' }], new_classes: ['Room'] }
			])
		).toEqual(new Set(['Hall']))
	})

	test('a deleted class is no longer SQLite-backed, and a later migration may re-add it', () => {
		expect(
			sqliteDurableObjectClassNames([
				{ new_sqlite_classes: ['Room', 'Lobby'] },
				{ deleted_classes: ['Room'] }
			])
		).toEqual(new Set(['Lobby']))
		expect(
			sqliteDurableObjectClassNames([
				{ new_classes: ['Room'] },
				{ deleted_classes: ['Room'], new_sqlite_classes: ['Room'] }
			])
		).toEqual(new Set(['Room']))
	})

	test('a class introduced again keeps its first backend, as a deployed class does', () => {
		expect(
			sqliteDurableObjectClassNames([{ new_classes: ['Room'] }, { new_sqlite_classes: ['Room'] }])
		).toEqual(new Set())
		expect(
			sqliteDurableObjectClassNames([{ new_sqlite_classes: ['Room'] }, { new_classes: ['Room'] }])
		).toEqual(new Set(['Room']))
	})

	test('a rename or deletion of a class nothing introduced is ignored rather than thrown', () => {
		expect(
			sqliteDurableObjectClassNames([
				{ deleted_classes: ['Ghost'], renamed_classes: [{ from: 'Phantom', to: 'Spirit' }] },
				{ new_sqlite_classes: ['Room'] }
			])
		).toEqual(new Set(['Room']))
	})
})

describe('markSqliteDurableObjects', () => {
	const sqliteClasses = new Set(['Room'])

	test('turns the SQLite-backed namespace into object form with useSQLite, and leaves the rest', () => {
		expect(
			markSqliteDurableObjects(
				{ ROOM: 'Room', COUNTER: 'Counter' },
				new Map([
					['ROOM', 'Room'],
					['COUNTER', 'Counter']
				]),
				sqliteClasses
			)
		).toEqual({ ROOM: { className: 'Room', useSQLite: true }, COUNTER: 'Counter' })
	})

	test('matches the configured class when the namespace runs a generated wrapper', () => {
		expect(
			markSqliteDurableObjects(
				{ ROOM: '__DevflareROOMRpcWrapper' },
				new Map([['ROOM', 'Room']]),
				sqliteClasses
			)
		).toEqual({ ROOM: { className: '__DevflareROOMRpcWrapper', useSQLite: true } })
	})

	test('keeps what an object entry already carries, such as its container', () => {
		const container = { images: [{ name: 'base', image: 'tag:1' }] }
		expect(
			markSqliteDurableObjects(
				{ ROOM: { className: 'Room', container } },
				new Map([['ROOM', 'Room']]),
				sqliteClasses
			)
		).toEqual({ ROOM: { className: 'Room', container, useSQLite: true } })
	})

	test('leaves a binding whose configured class is unknown untouched, and does not mutate its input', () => {
		const input = { ROOM: 'Room' }
		expect(markSqliteDurableObjects(input, new Map(), sqliteClasses)).toEqual({ ROOM: 'Room' })
		markSqliteDurableObjects(input, new Map([['ROOM', 'Room']]), sqliteClasses)
		expect(input).toEqual({ ROOM: 'Room' })
	})
})
