import type { APIClientOptions } from '../../../cloudflare/api'
import {
	compareCreatedToken,
	type TokenCreateCondition,
	type TokenCreatePolicy
} from '../../../cloudflare/token-permissions'
import { deleteAccountOwnedAPIToken, getAccountOwnedAPIToken } from '../../../cloudflare/tokens'

/*
	──────────────────────────────────────────────────────────────────────────────
	              A narrowed token is read back before it is handed over
	──────────────────────────────────────────────────────────────────────────────
	A token made with --flags, --expires or an IP filter is read back from
	Cloudflare and compared with the request. When they differ, or it cannot be
	read back, devflare deletes it and shows no secret: a token wider than asked
	for, or without its expiry or IP filter, is worse than no token.

	→ KEY: this is what makes the parts of the request Cloudflare's API reference
	  does not settle safe to send: the single-Worker resource key, and the IP
	  condition's key, which the reference and the how-to page spell differently.
	  Either Cloudflare stored exactly what was asked, or the token is gone.
*/

/** What reading a created token back found. */
export type CreatedTokenVerdict =
	| { kind: 'matches' }
	| {
			kind: 'differs'
			/** One sentence per difference, or why the token could not be read back. */
			differences: string[]
			/** Whether devflare deleted the token; when false, `deleteError` says why. */
			deleted: boolean
			deleteError?: string
	  }

/**
 * @description Read a just-created token back, compare it with its request, and delete it when
 * it differs.
 *
 * @param accountId - the account that owns the token.
 * @param tokenId - the created token's id.
 * @param requested - the policies, expiry and condition the create request carried.
 * @param clientOptions - API client options with the bootstrap token, which may read and delete
 *   tokens.
 * @returns `matches`, or the differences and whether the token was deleted. Never throws for a
 *   failed read or delete: both are reported in the verdict, so the caller can still say
 *   which token id may need deleting by hand.
 */
export async function verifyCreatedToken(
	accountId: string,
	tokenId: string,
	requested: {
		policies: TokenCreatePolicy[]
		expiresOn?: Date
		condition?: TokenCreateCondition
	},
	clientOptions: APIClientOptions
): Promise<CreatedTokenVerdict> {
	let differences: string[]
	try {
		const stored = await getAccountOwnedAPIToken(accountId, tokenId, clientOptions)
		differences = compareCreatedToken(requested, stored)
	} catch (error) {
		// RECOVER: an unreadable token is treated as one that differs, so it is deleted rather
		// than handed over unchecked; the reason is reported with the verdict.
		const message = error instanceof Error ? error.message : String(error)
		differences = [`could not read the token back: ${message}`]
	}

	if (differences.length === 0) {
		return { kind: 'matches' }
	}

	try {
		await deleteAccountOwnedAPIToken(accountId, tokenId, clientOptions)
		return { kind: 'differs', differences, deleted: true }
	} catch (error) {
		// REPORT: the caller prints the token id so a person can delete it by hand.
		const deleteError = error instanceof Error ? error.message : String(error)
		return { kind: 'differs', differences, deleted: false, deleteError }
	}
}
