import { describe, expect, test } from 'bun:test'
import {
	describeAfterUploadRoutingFailure,
	describeRoutesNotSet
} from '../../../src/cli/commands/deploy/after-upload'
import { EmailRouteError } from '../../../src/config/deploy-zones'

const NO_PROGRESS = { created: [], existing: [], warnings: [] }
const CATCH_ALL = 'Email catch-all (zone example.com)'

/** A failed write of the catch-all, handing mail to `worker`. */
function failedWrite(worker: string, message = 'Workers Script Info not found'): EmailRouteError {
	return new EmailRouteError(
		{ route: CATCH_ALL, operation: 'write', worker },
		new Error(`Cloudflare PUT failed (2016): ${message}`)
	)
}

describe('describeAfterUploadRoutingFailure', () => {
	test('says the Worker WAS uploaded, names the route and its target, and keeps what Cloudflare said', () => {
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			versionId: 'version-1',
			error: failedWrite('demo-emailing'),
			progress: NO_PROGRESS
		})

		expect(message).toContain('"demo-emailing" WAS uploaded (version version-1)')
		expect(message).toContain(`${CATCH_ALL} → Worker "demo-emailing" could not be set`)
		expect(message).toContain('Workers Script Info not found')
		// The cause appears once — not again inside a route-prefixed copy of itself.
		expect(message.split('Workers Script Info not found')).toHaveLength(2)
		expect(message).not.toContain('to it')
		expect(message).toContain('Re-run `devflare deploy` to retry')
	})

	test('a route to ANOTHER Worker says to deploy that one first, not that a re-run will fix it', () => {
		// Mutant: one message for every write failure tells the operator to re-run a deploy that
		// cannot create `billing`.
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: failedWrite('billing'),
			progress: NO_PROGRESS
		})

		expect(message).toContain('→ Worker "billing" could not be set')
		expect(message).toContain('re-running this deploy cannot create it')
		expect(message).not.toContain('Re-run `devflare deploy` to retry')
	})

	test('a failed READ says nothing changed, not that mail is lost', () => {
		// Mutant: treating a read like a write tells the operator a live route is gone.
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: new EmailRouteError(
				{ route: CATCH_ALL, operation: 'read', worker: 'demo-emailing' },
				new Error('Cloudflare GET failed: 503')
			),
			progress: NO_PROGRESS
		})

		expect(message).toContain('could not be read: Cloudflare GET failed: 503')
		expect(message).toContain('whatever an earlier deploy set is still in place')
		expect(message).not.toContain('could not be set')
		expect(message).not.toContain('not reaching')
	})

	test('an error that names no route still says the Worker shipped', () => {
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: new Error('network down'),
			progress: NO_PROGRESS
		})

		expect(message).toContain('"demo-emailing" WAS uploaded,')
		expect(message).toContain(
			'a Worker-targeted Email Routing route could not be set: network down'
		)
	})

	test('lists the routes this deploy set before the failure, and only when there were any', () => {
		const withProgress = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: failedWrite('demo-emailing', 'boom'),
			progress: {
				created: ['Email rule inbox@example.com (zone example.com)'],
				existing: [],
				warnings: []
			}
		})
		const without = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: failedWrite('demo-emailing', 'boom'),
			progress: NO_PROGRESS
		})

		expect(withProgress).toContain(
			'Set by this deploy before the failure: Email rule inbox@example.com (zone example.com).'
		)
		expect(without).not.toContain('before the failure')
	})
})

describe('describeRoutesNotSet', () => {
	test('names each route and why it was not set', () => {
		const sentence = describeRoutesNotSet(
			['Email catch-all for example.com → Worker demo-emailing'],
			'the upload failed'
		)

		expect(sentence).toContain('was NOT set, because the upload failed')
		expect(sentence).toContain('Email catch-all for example.com → Worker demo-emailing')
	})

	test('says nothing when no route was owed', () => {
		expect(describeRoutesNotSet(undefined, 'the upload failed')).toBe('')
		expect(describeRoutesNotSet([], 'the upload failed')).toBe('')
	})
})
