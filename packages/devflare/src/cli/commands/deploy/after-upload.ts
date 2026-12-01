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
//   changed. So the message says what shipped, which route failed, whether it
//   was only READ (nothing about it changed) or WRITTEN, which Worker it hands
//   mail to, and suggests a re-run only where a re-run could help.
// → KEY: every OTHER exit between preparation and this step leaves those routes
//   unset, and says so through `describeRoutesNotSet` — preparation may already
//   have enabled routing and rewritten the zone's MX records.

import { EmailRouteError, type ZoneProvisionResult } from '../../../config/deploy-zones'

/**
 * @description Say why the after-upload Email Routing step failed, in words an operator can act on.
 *
 * @param input.workerName - the Worker that was uploaded.
 * @param input.versionId - its uploaded version, when known.
 * @param input.error - what the step threw; an `EmailRouteError` names its route, operation and target.
 * @param input.progress - what the step set or found before it failed.
 * @returns one message saying the Worker WAS uploaded, which route failed and why, and what to do.
 */
export function describeAfterUploadRoutingFailure(input: {
	workerName: string
	versionId?: string
	error: unknown
	progress: ZoneProvisionResult
}): string {
	const failed = input.error instanceof EmailRouteError ? input.error : undefined
	const cause =
		failed?.cause instanceof Error
			? failed.cause.message
			: input.error instanceof Error
				? input.error.message
				: String(input.error)
	const version = input.versionId ? ` (version ${input.versionId})` : ''
	const target = failed?.worker ? ` → Worker "${failed.worker}"` : ''
	const route = failed ? `${failed.route}${target}` : 'a Worker-targeted Email Routing route'

	const parts = [
		`The Worker "${input.workerName}" WAS uploaded${version}, but Email Routing failed.`
	]

	if (failed?.operation === 'read') {
		parts.push(
			`${route} could not be read: ${cause}.`,
			'This deploy changed nothing about it, so whatever an earlier deploy set is still in place.',
			'Re-run `devflare deploy` to retry.'
		)
	} else {
		parts.push(
			`${route} could not be set: ${cause}.`,
			'That route still does what it did before this deploy — nothing, if it is new.'
		)
		parts.push(
			failed?.worker && failed.worker !== input.workerName
				? `"${failed.worker}" is not the Worker this deploy uploads: if it does not exist in this account, deploy it (or correct the name) first — re-running this deploy cannot create it — then re-run \`devflare deploy\`.`
				: 'Re-run `devflare deploy` to retry; routes that are already correct are left as they are.'
		)
	}

	if (input.progress.created.length > 0) {
		parts.push(`Set by this deploy before the failure: ${input.progress.created.join('; ')}.`)
	}

	return parts.join(' ')
}

/**
 * @description Name the Worker routes a deploy that stopped early did NOT set.
 *
 * @param routes - the after-upload step's route labels; empty when it was not owed.
 * @param reason - why the step did not run, as a clause (`the upload failed`).
 * @returns a sentence to append to the failure, or an empty string when nothing was left unset.
 */
export function describeRoutesNotSet(routes: string[] | undefined, reason: string): string {
	if (!routes || routes.length === 0) return ''

	return (
		` Email Routing to a Worker was NOT set, because ${reason}: ${routes.join('; ')}. ` +
		'Any other zone changes listed above were already made. A later successful `devflare deploy` sets these routes.'
	)
}
