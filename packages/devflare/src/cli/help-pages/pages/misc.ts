import { createRemoteSubcommandPage, entry } from '../shared'
import type { HelpPage } from '../types'

export const MISC_HELP_PAGES: HelpPage[] = [
	{
		path: ['worker'],
		summary: 'Rename and manage Worker control-plane operations',
		usage: ['devflare worker rename <old-name> --to <new-name> [--config <path>] [--account <id>]'],
		description: [
			'Currently, `rename` is the supported worker control-plane operation.',
			'Devflare renames the remote Worker when needed and updates the matching local config name when it can resolve it safely.'
		],
		subcommands: [entry('rename', 'Rename a Worker and sync the matching devflare config name')],
		options: [
			entry('--to <new-name>', 'New Worker name for the `rename` subcommand'),
			entry(
				'--config <path>',
				'Choose the config file to update when multiple configs might match'
			),
			entry('--account <id>', 'Use a specific Cloudflare account when renaming the remote Worker')
		],
		examples: [
			entry(
				'devflare worker rename documentation --to devflare-documentation',
				'Rename a Worker and sync the matching config'
			)
		],
		notes: [
			'Devflare warns about local service binding and Durable Object references that still point at the old Worker name so you can update them manually if needed.'
		]
	},
	{
		path: ['worker', 'rename'],
		summary: 'Rename a Worker and sync the matching config',
		usage: ['devflare worker rename <old-name> --to <new-name> [--config <path>] [--account <id>]'],
		description: [
			'Renames the remote Worker when necessary, updates the top-level `name` field in the selected config, and then warns about any remaining local references to the old Worker name.'
		],
		arguments: [
			entry('<old-name>', 'Current Worker name'),
			entry('--to <new-name>', 'Required new Worker name')
		],
		options: [
			entry('--config <path>', 'Choose the config file to update when multiple configs may match'),
			entry('--account <id>', 'Use a specific Cloudflare account for the remote rename')
		],
		examples: [
			entry(
				'devflare worker rename docs --to devflare-docs',
				'Rename the Worker and sync the selected config'
			)
		]
	},
	{
		path: ['tokens'],
		summary: 'Manage Devflare-managed Cloudflare API tokens',
		usage: [
			'devflare tokens --list [--account <id>]',
			'devflare tokens --new [name] [--account <id>] [--all-flags]',
			"devflare tokens --new <name> --flags <flag,…> [--zones <zone,…> | '*'] [--workers <worker,…>] [--expires <when>] [--allow-ip <cidr,…>] [--deny-ip <cidr,…>] [--dry-run]",
			'devflare tokens --show [name] [--format <pretty|json>]',
			'devflare tokens --list-flags [--format <pretty|json>]',
			'devflare tokens --roll [name] [--account <id>]',
			'devflare tokens --delete [name] [--account <id>]',
			'devflare tokens --delete-all [--account <id>]'
		],
		description: [
			'Creates, inspects, rolls, and deletes Devflare-managed account-owned API tokens using a bootstrap token that already has token-management permissions.',
			'Without `--flags`, `--new` grants Devflare’s fixed set of Workers, D1, R2, Queues, DNS, Email, SSL, Zone and related permission groups over the account and all its zones. With `--flags`, it grants exactly the permission groups named, on the account, the zones named with `--zones`, or the Workers named with `--workers`, and nothing else.',
			'The bootstrap token is asked for at a hidden prompt when it is left out, or read from standard input with `--token-stdin`. Passing it as the first argument still works, but puts it in the process list while devflare runs, so devflare warns.',
			'Token names are normalized to the `devflare-` prefix automatically.'
		],
		arguments: [
			entry(
				'[bootstrap-token]',
				'Account-owned bootstrap token with Cloudflare API token-management permissions; leave it out to be asked for it'
			)
		],
		options: [
			entry('--list', 'List Devflare-managed account-owned tokens'),
			entry('--new [name]', 'Create a Devflare-managed account-owned token'),
			entry(
				'--show [name]',
				'Print what a token may do, read from Cloudflare: each permission on each resource, the expiry and the IP filter; every token on the account when no name is given'
			),
			entry(
				'--list-flags',
				'List every permission flag this account offers and what it applies to'
			),
			entry('--roll [name]', 'Roll a Devflare-managed token secret'),
			entry('--delete [name]', 'Delete a Devflare-managed token by name'),
			entry('--delete-all', 'Delete every Devflare-managed token in the selected account'),
			entry('--account <id>', 'Use a specific Cloudflare account'),
			entry('--token-stdin', 'Read the bootstrap token from standard input instead of the prompt'),
			entry(
				'--flags <flag,…>',
				'With `--new`, grant exactly these permission groups. A flag is the group’s Cloudflare name in capitals with underscores (`D1 Read` → `D1_READ`); `_EDIT` matches the API’s `_WRITE` group when no group is literally named Edit'
			),
			entry(
				"--zones <zone,…> | '*'",
				'Where zone-scoped flags apply: zone names (the bootstrap token then needs Zone Read) or zone ids, or every zone. A flag Cloudflare publishes for both the account and zones goes on these zones instead of the account'
			),
			entry(
				'--workers <worker,…>',
				'Where single-Worker flags apply: Worker names (the bootstrap token then needs Workers Scripts Read) or script tags'
			),
			entry(
				'--expires <when>',
				'When the token stops working: a duration (`12h`, `30d`, `8w`), a date (`2027-01-31`, start of day UTC) or a timestamp with a time zone'
			),
			entry('--allow-ip <cidr,…>', 'Accept the token only from these addresses or CIDR ranges'),
			entry('--deny-ip <cidr,…>', 'Refuse the token from these addresses or CIDR ranges'),
			entry('--dry-run', 'With `--new`, print the create request instead of creating the token'),
			entry('--format <pretty|json>', 'With `--show` or `--list-flags`, print JSON for scripts'),
			entry(
				'--all-flags',
				'With `--new` and no `--flags`, include every reusable account/zone-scoped permission group'
			)
		],
		examples: [
			entry('devflare tokens --list', 'List managed tokens, asking for the bootstrap token'),
			entry(
				'devflare tokens --new preview',
				'Create a managed token named `devflare-preview` with Devflare’s fixed set'
			),
			entry(
				'devflare tokens --new reader --flags ACCOUNT_SETTINGS_READ,D1_READ,WORKERS_R2_STORAGE_READ --expires 90d --allow-ip 203.0.113.7',
				'Create a read-only token that expires in 90 days and works only from one address'
			),
			entry(
				'devflare tokens --new routes --flags WORKERS_ROUTES_WRITE --zones example.com,example.app',
				'Create a token that may change Worker routes on two zones and nothing else'
			),
			entry(
				'devflare tokens --show reader --format json',
				'Print what `devflare-reader` may do, as JSON'
			),
			entry('devflare tokens --list-flags', 'List the flags `--flags` accepts on this account'),
			entry(
				'op read op://vault/cloudflare/bootstrap | devflare tokens --token-stdin --roll preview',
				'Roll `devflare-preview` with a bootstrap token piped from a password manager'
			),
			entry(
				'devflare tokens --delete-all',
				'Delete every Devflare-managed token for the selected account'
			)
		],
		notes: [
			'Fixed-set tokens include the selected account resource and all zones in that account so deploys can manage Worker routes and custom-domain route state.',
			'A token made with `--flags`, `--expires`, `--allow-ip` or `--deny-ip` is read back from Cloudflare after it is created. When Cloudflare stored anything other than what was asked for, devflare deletes the token again and shows no secret.',
			'A zone-scoped flag needs `--zones`, and a single-Worker flag needs `--workers`; devflare refuses rather than letting a token reach every zone or Worker by default.',
			'Cloudflare only returns token secrets once for create and roll operations, so store them immediately.'
		]
	},
	{
		path: ['tail'],
		summary: 'Stream live logs from a deployed Worker',
		usage: [
			'devflare tail [worker] [--worker <name>] [--format <pretty|json>] [--account <id>] [--config <path>]'
		],
		description: [
			'Streams live request logs and exceptions from a Worker that is already deployed to Cloudflare, using Cloudflare’s Workers Trace (tail) API.',
			'This command is inherently remote: it opens a real tail session against your live Worker. There is no local emulation of deployed traffic — use `devflare dev` and `cf.tail.trigger()` for local/offline tail-handler testing.'
		],
		arguments: [
			entry('[worker]', 'Worker name to tail (defaults to --worker, then the config `name`)')
		],
		options: [
			entry('--worker <name>', 'Worker name to tail instead of the configured `name`'),
			entry(
				'--format <pretty|json>',
				'Output format: human-readable lines (default) or raw JSON events'
			),
			entry('--account <id>', 'Use a specific Cloudflare account instead of the resolved default'),
			entry(
				'--config <path>',
				'Use a specific devflare config file to resolve the Worker name/account'
			)
		],
		examples: [
			entry('devflare tail', 'Stream logs from the Worker named in the current config'),
			entry('devflare tail my-worker', 'Stream logs from an explicitly named Worker'),
			entry(
				'devflare tail --format json',
				'Stream raw JSON tail events for piping into other tools'
			)
		],
		notes: [
			'Requires Cloudflare authentication (`devflare login` or CLOUDFLARE_API_TOKEN) and a resolvable account id.',
			'Press Ctrl-C to stop; Devflare deletes the tail session and closes the WebSocket on exit. Cloudflare also expires idle tail sessions on its own.'
		]
	},
	{
		path: ['ai'],
		summary: 'Show Workers AI pricing information',
		usage: ['devflare ai'],
		description: ['Prints the built-in Workers AI pricing reference bundled with Devflare.'],
		examples: [entry('devflare ai', 'Print the bundled Workers AI pricing reference')],
		notes: [
			'This command does not currently query live account state; it prints the pricing table bundled with the current Devflare build.'
		]
	},
	{
		path: ['remote'],
		summary: 'Manage remote test mode for paid Cloudflare features',
		usage: [
			'devflare remote [status]',
			'devflare remote enable [minutes]',
			'devflare remote disable'
		],
		description: [
			'Remote mode enables tests that hit real Cloudflare infrastructure for services such as AI and Vectorize.',
			'The default action is `status`.'
		],
		subcommands: [
			entry('status', 'Show the current effective remote-mode status'),
			entry(
				'enable [minutes]',
				'Enable remote mode for a bounded duration (defaults to 30 minutes)'
			),
			entry('disable', 'Disable remote mode immediately')
		],
		examples: [
			entry('devflare remote', 'Show the current remote-mode status'),
			entry('devflare remote enable 30', 'Enable remote mode for 30 minutes'),
			entry('devflare remote disable', 'Disable remote mode')
		],
		notes: [
			'Remote tests use real Cloudflare services and may incur costs.',
			'`DEVFLARE_REMOTE` can keep remote mode active even after you run `disable`.'
		]
	},
	createRemoteSubcommandPage(
		'status',
		'Show the current effective remote-mode status',
		['devflare remote status'],
		[
			'Shows whether remote mode is active, where that state came from, and when it expires if it is time-limited.'
		],
		[entry('devflare remote status', 'Inspect the current remote-mode status')],
		['`devflare remote` without a subcommand behaves the same way.']
	),
	createRemoteSubcommandPage(
		'enable',
		'Enable remote test mode',
		['devflare remote enable [minutes]'],
		[
			'Enables remote test mode for the given duration, defaulting to 30 minutes when the duration is omitted or invalid.'
		],
		[
			entry('devflare remote enable', 'Enable remote mode for the default 30 minutes'),
			entry('devflare remote enable 90', 'Enable remote mode for 90 minutes')
		],
		['Remote tests can incur real Cloudflare costs, so prefer the shortest useful duration.']
	),
	createRemoteSubcommandPage(
		'disable',
		'Disable remote test mode',
		['devflare remote disable'],
		['Disables the stored remote-mode window immediately.'],
		[entry('devflare remote disable', 'Disable remote mode immediately')],
		[
			'If `DEVFLARE_REMOTE` is still set in the environment, effective remote mode may remain active until you unset it.'
		]
	)
]
