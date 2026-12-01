import { describe, expect, test } from 'bun:test'
import { describeAfterUploadRoutingFailure } from '../../../src/cli/commands/deploy/after-upload'
import { EmailRouteError } from '../../../src/config/deploy-zones'

const NO_PROGRESS = { created: [], existing: [], warnings: [] }

describe('describeAfterUploadRoutingFailure', () => {
	test('says the Worker WAS uploaded, names the route, and keeps what Cloudflare said', () => {
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			versionId: 'version-1',
			error: new EmailRouteError(
				'Email catch-all (zone example.com)',
				new Error('Cloudflare PUT failed (2016): Workers Script Info not found')
			),
			progress: NO_PROGRESS
		})

		expect(message).toContain('"demo-emailing" WAS uploaded (version version-1)')
		expect(message).toContain('Email catch-all (zone example.com) failed')
		expect(message).toContain('Workers Script Info not found')
		// The cause appears once — not again inside a route-prefixed copy of itself.
		expect(message.split('Workers Script Info not found')).toHaveLength(2)
		expect(message).toContain('Re-run `devflare deploy`')
	})

	test('an error that names no route still says the Worker shipped', () => {
		const message = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: new Error('network down'),
			progress: NO_PROGRESS
		})

		expect(message).toContain('"demo-emailing" WAS uploaded,')
		expect(message).toContain('a Worker-targeted Email Routing route failed — network down')
	})

	test('lists the routes this deploy set before the failure, and only when there were any', () => {
		const withProgress = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: new EmailRouteError('Email catch-all (zone example.com)', new Error('boom')),
			progress: {
				created: ['Email rule inbox@example.com (zone example.com)'],
				existing: [],
				warnings: []
			}
		})
		const without = describeAfterUploadRoutingFailure({
			workerName: 'demo-emailing',
			error: new EmailRouteError('Email catch-all (zone example.com)', new Error('boom')),
			progress: NO_PROGRESS
		})

		expect(withProgress).toContain(
			'Set by this deploy before the failure: Email rule inbox@example.com (zone example.com).'
		)
		expect(without).not.toContain('before the failure')
	})
})
