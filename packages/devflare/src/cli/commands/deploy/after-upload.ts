// =============================================================================
// Deploy After-Upload Zone Work — Email Routing that needs the Worker to exist
// =============================================================================
//
// Email Routing rules and catch-alls whose action is `worker` are reconciled
// AFTER Wrangler's upload rather than in deploy preparation, because Cloudflare
// refuses a route naming a Worker that does not exist yet (`2016: Workers Script
// Info not found`) — the first deploy of any app routing mail to itself.
//
// → KEY: a failure here comes after a SUCCESSFUL upload. The Worker is live, and
//   an operator told only "Deployment failed" would reasonably believe nothing
//   changed. The message therefore says what shipped, which route did not, and
//   that re-running is safe.

import { EmailRouteError, type ZoneProvisionResult } from '../../../config/deploy-zones'

/**
 * @description Say why the after-upload Email Routing step failed, in words an operator can act on.
 *
 * @param input.workerName - the Worker that was uploaded.
 * @param input.versionId - its uploaded version, when known.
 * @param input.error - what the step threw; an `EmailRouteError` names its route.
 * @param input.progress - what the step set or found before it failed.
 * @returns one message saying the Worker WAS uploaded, which route failed and why, and how to retry.
 */
export function describeAfterUploadRoutingFailure(input: {
	workerName: string
	versionId?: string
	error: unknown
	progress: ZoneProvisionResult
}): string {
	const version = input.versionId ? ` (version ${input.versionId})` : ''
	const route =
		input.error instanceof EmailRouteError
			? input.error.route
			: 'a Worker-targeted Email Routing route'
	const cause =
		input.error instanceof EmailRouteError && input.error.cause instanceof Error
			? input.error.cause.message
			: input.error instanceof Error
				? input.error.message
				: String(input.error)

	const parts = [
		`The Worker "${input.workerName}" WAS uploaded${version}, but Email Routing to it could not be completed: ${route} failed — ${cause}.`,
		'Mail for that route is not reaching the Worker until this is fixed.'
	]
	if (input.progress.created.length > 0) {
		parts.push(`Set by this deploy before the failure: ${input.progress.created.join('; ')}.`)
	}
	parts.push(
		'Re-run `devflare deploy` to retry; routes that are already correct are left as they are.'
	)

	return parts.join(' ')
}
