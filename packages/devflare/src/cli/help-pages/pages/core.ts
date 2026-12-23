import { COMMANDS, COMMON_OPTIONS, entry } from '../shared'
import type { HelpPage } from '../types'

export const CORE_HELP_PAGES: HelpPage[] = [
	{
		path: [],
		summary: 'Config compiler + CLI orchestrator for Cloudflare Workers',
		usage: ['devflare <command> [options]'],
		description: [
			'Use `devflare <command> --help` or `devflare help <command>` to see a detailed command guide.',
			'Devflare commands resolve local config first, then bridge that config to Wrangler-compatible Cloudflare workflows.'
		],
		subcommands: [
			entry('init [name]', 'Create a new devflare project'),
			entry('dev', 'Start the development server'),
			entry('workspace dev', 'Run several apps in one Miniflare with shared live bindings'),
			entry('build', 'Build for production'),
			entry('deploy', 'Deploy explicitly to production or preview'),
			entry('types', 'Generate TypeScript types'),
			entry('doctor', 'Check project configuration'),
			entry('config', 'Print resolved Devflare/Wrangler config'),
			entry('account', 'View Cloudflare account info and resource inventories'),
			entry('login', 'Authenticate with Cloudflare via Wrangler'),
			entry('previews', 'Inspect and clean dedicated preview Workers and scopes'),
			entry('productions', 'Inspect and manage live production Workers and deployments'),
			entry('worker', 'Rename and manage Worker control-plane operations'),
			entry('tokens', 'Manage Devflare-managed Cloudflare API tokens'),
			entry('secrets', 'Manage local Secrets Store values'),
			entry('tail', 'Stream live logs from a deployed Worker'),
			entry('ai', 'View Workers AI pricing information'),
			entry('remote', 'Manage remote test mode for paid Cloudflare features'),
			entry('help', 'Show command overview or a command-specific help page'),
			entry('version', 'Show the installed devflare version')
		],
		options: COMMON_OPTIONS,
		optionSectionTitle: 'common options',
		examples: [
			entry('devflare dev', 'Start worker-only or unified local development'),
			entry('devflare deploy --prod', 'Deploy explicitly to production'),
			entry('devflare deploy --preview next', 'Deploy a named preview scope directly'),
			entry(
				'devflare previews cleanup --scope next --apply',
				'Delete one dedicated preview scope and its preview-owned resources'
			),
			entry('devflare productions', 'Inspect live production Workers and active deployments'),
			entry(
				'devflare secrets --local --store store-123 --name api-token --value local-token',
				'Set a local Secrets Store value'
			),
			entry('devflare help deploy', 'Show the detailed deploy help page')
		],
		notes: [
			'Commands that support `--config` and `--env` document that explicitly in their own help pages.'
		]
	},
	{
		path: ['init'],
		summary: 'Create a new devflare project',
		usage: ['devflare init [name] [--template <minimal|api>]'],
		description: [
			'Scaffolds a new project directory with a starter `devflare.config.ts`, TypeScript config, and package.json scripts.',
			'Use the `api` template when you want middleware and API routing structure out of the box.'
		],
		arguments: [entry('[name]', 'Project directory name (defaults to `my-devflare-app`)')],
		options: [entry('--template <minimal|api>', 'Pick the starter template to scaffold')],
		examples: [
			entry('devflare init my-app', 'Create a minimal starter called `my-app`'),
			entry(
				'devflare init edge-api --template api',
				'Create the API starter with middleware structure'
			)
		],
		notes: [
			'The command writes files only; install dependencies afterward with `bun install`.',
			'Generated starter scripts expect `devflare dev`, `devflare build`, `devflare deploy`, and `devflare types`.'
		]
	},
	{
		path: ['dev'],
		summary: 'Start the development server',
		usage: [
			'devflare dev [--config <path>] [--port <port>] [--runtime-port <port>] [--runtime-host <host>] [--bridge-port <port>] [--browser-shim-port <port>] [--persist] [--verbose] [--debug] [--log | --log-temp]'
		],
		description: [
			'Starts a worker-only Miniflare server by default, and automatically enables Vite when the current package has an effective local Vite setup.',
			'Also watches Worker and Durable Object source files, rebuilding and hot-reloading them as they change.',
			'Referenced service bindings declared with `ref()` are started in the same local Miniflare runtime so full-stack packages can call their local API workers.'
		],
		options: [
			entry('--config <path>', 'Use a specific devflare config file'),
			entry(
				'--port <port>',
				'Preferred Vite dev server port (defaults to 5173 when Vite is enabled)'
			),
			entry(
				'--runtime-port <port>',
				'Preferred local Miniflare runtime/bridge port (defaults to server.port, then 8787)'
			),
			entry(
				'--runtime-host <host>',
				'Host the local Miniflare runtime binds to (defaults to server.host, then 127.0.0.1)'
			),
			entry(
				'--bridge-port <port>',
				'Alias for --runtime-port; also honored via DEVFLARE_BRIDGE_PORT'
			),
			entry(
				'--browser-shim-port <port>',
				'Port the local Browser Rendering shim listens on (defaults to 8788); also honored via DEVFLARE_BROWSER_SHIM_PORT'
			),
			entry('--persist', 'Persist Miniflare storage between restarts'),
			entry('--verbose', 'Increase logging verbosity'),
			entry('--debug', 'Enable extra debug logging and stack traces'),
			entry('--log', 'Mirror dev output into a timestamped `.log-*` file'),
			entry('--log-temp', 'Mirror dev output into `.log`, overwriting the file each run')
		],
		examples: [
			entry('devflare dev', 'Start local development with automatic Vite detection'),
			entry('devflare dev --port 3000', 'Use a custom Vite port when Vite is enabled'),
			entry(
				'devflare dev --runtime-port 8788',
				'Use a custom local runtime port when another project owns 8787'
			),
			entry(
				'devflare dev --runtime-port 8790 --browser-shim-port 8791',
				'Run a second dev server beside one that already owns 8787 and the browser shim'
			),
			entry(
				'devflare dev --persist --log-temp',
				'Keep Miniflare state and overwrite `.log` on each run'
			)
		],
		notes: [
			'Worker-only mode is the default when no effective local `vite.config.*` is present.',
			'Runtime host/port resolve as CLI flag, then DEVFLARE_RUNTIME_HOST/DEVFLARE_RUNTIME_PORT (and DEVFLARE_BRIDGE_PORT), then `server` config, then 127.0.0.1:8787.',
			'The Browser Rendering shim is a listener of its own, so two dev servers that both bind `browser` also need distinct `--browser-shim-port` (or DEVFLARE_BROWSER_SHIM_PORT) values, not just distinct runtime ports.',
			'`--log` and `--log-temp` still print to the terminal; they add a file mirror instead of redirecting output away.'
		]
	},
	{
		path: ['workspace'],
		summary: 'Run several devflare apps in one shared local runtime',
		usage: [
			'devflare workspace dev [--config <path>] [--no-persist] [--browser-shim-port <port>] [--verbose] [--debug]'
		],
		description: [
			'Co-hosts every app listed in a `devflare.workspace.ts` manifest inside ONE Miniflare instance, so workers that bind the same D1/KV/R2/Durable Object id share LIVE state in dev — a write by one app is immediately visible to the others, exactly as they share one managed resource in production.',
			'Each app is still exposed on its own browser-reachable origin via a per-app direct socket, so the cross-origin split (e.g. `ui.localhost` ↔ `api.ui.localhost`) is preserved. Vite apps are spawned as child processes pointed at the shared instance.',
			'Strictly opt-in: it changes nothing about the per-app `devflare dev` path.'
		],
		subcommands: [entry('dev', 'Start the shared workspace dev server')],
		options: [
			entry('--config <path>', 'Use a specific workspace manifest file'),
			entry(
				'--no-persist',
				'Keep workspace storage in-memory instead of `.devflare/workspace-data`'
			),
			entry(
				'--browser-shim-port <port>',
				'First Browser Rendering shim port; each app that binds browser rendering uses this plus its index (defaults to 9700). Also honored via DEVFLARE_BROWSER_SHIM_PORT'
			),
			entry('--verbose', 'Increase logging verbosity'),
			entry('--debug', 'Enable extra debug logging in the gateway workers')
		],
		examples: [
			entry('devflare workspace dev', 'Start all manifest apps sharing one instance'),
			entry('devflare workspace dev --no-persist', 'Run with ephemeral storage'),
			entry(
				'devflare workspace dev --browser-shim-port 9800',
				'Move the per-app browser-shim block when another instance owns 9700'
			)
		],
		notes: [
			'Requires a `devflare.workspace.ts` at the current directory exporting `defineWorkspace({ apps: [...] })`.',
			'Each app declares a `port` (pure worker) or `bridgePort` + `vitePort` (Vite app); those ports must be unique across the workspace.',
			'Migrations run once per app against the shared store (the migration ledger dedupes shared files). Worker/DO hot reload inside the shared instance is not wired yet — restart to pick up worker source changes.',
			'A persisting workspace holds an OS lock on `<persist>.coordinator.lock` (holder note beside it) for its whole life, so a second coordinator on the same persist dir is refused, naming the first. Another holder that left a `deadline` in its note is waited for (up to 120s); an unidentified one for 10s. Opt out with DEVFLARE_PERSIST_LOCK=0; `--no-persist` takes no lock.'
		]
	},
	{
		path: ['workspace', 'dev'],
		summary: 'Start the shared workspace dev server',
		usage: [
			'devflare workspace dev [--config <path>] [--no-persist] [--browser-shim-port <port>] [--verbose] [--debug]'
		],
		description: [
			'Loads the workspace manifest, prepares each app with the same pipeline `devflare dev` uses, merges their workers into one Miniflare instance with shared bindings, and exposes each app on its own direct socket.'
		],
		options: [
			entry('--config <path>', 'Use a specific workspace manifest file'),
			entry('--no-persist', 'Keep workspace storage in-memory'),
			entry(
				'--browser-shim-port <port>',
				'First Browser Rendering shim port; each app that binds browser rendering uses this plus its index (defaults to 9700). Also honored via DEVFLARE_BROWSER_SHIM_PORT'
			),
			entry('--verbose', 'Increase logging verbosity'),
			entry('--debug', 'Enable extra debug logging in the gateway workers')
		],
		examples: [entry('devflare workspace dev', 'Start all manifest apps sharing one instance')],
		notes: [
			'Takes the coordinator lock (`<persist>.coordinator.lock`) before opening the store and releases it after the shared instance has stopped; a second coordinator on the same persist dir is refused. DEVFLARE_PERSIST_LOCK=0 opts out.'
		]
	},
	{
		path: ['build'],
		summary: 'Build production deployment artifacts',
		usage: ['devflare build [--config <path>] [--env <name>] [--debug]'],
		description: [
			'Resolves your Devflare config locally, applies environment overrides, and generates the build artifacts used by deploy flows.',
			'Build preserves named bindings instead of provisioning Cloudflare resources, so it is the safest way to inspect what Devflare will hand to deploy before you actually ship.'
		],
		options: [
			entry('--config <path>', 'Use a specific devflare config file'),
			entry('--env <name>', 'Resolve `config.env[name]` before building artifacts'),
			entry('--debug', 'Print stack traces when build preparation fails')
		],
		examples: [
			entry('devflare build', 'Build the default environment'),
			entry('devflare build --env production', 'Build using `config.env.production`')
		],
		notes: [
			'Build currently writes `.devflare/wrangler.jsonc`, `.devflare/build/wrangler.jsonc`, and `.wrangler/deploy/config.json`.',
			'Build does not query or provision Cloudflare account resources on its own; name-based bindings stay as names in the generated artifacts until deploy time.',
			'`devflare deploy` runs the same artifact preparation step automatically before invoking Wrangler, unless you provide `--build <path>` to reuse an existing build artifact.'
		]
	},
	{
		path: ['deploy'],
		summary: 'Deploy explicitly to Cloudflare production or preview targets',
		usage: [
			'devflare deploy --prod [--config <path>] [--build <path>] [--message <text>] [--tag <text>] [--debug]',
			'devflare deploy --production [--config <path>] [--build <path>] [--message <text>] [--tag <text>] [--debug]',
			'devflare deploy --preview <name> [--config <path>] [--build <path>] [--message <text>] [--tag <text>]',
			'devflare deploy --preview [--config <path>] [--build <path>] [--branch-name <branch>] [--message <text>] [--tag <text>]',
			'devflare deploy --prod --percentage <n> [--version <current-version-id>] [--config <path>] [--message <text>]',
			'devflare deploy --prod --secrets-file <path>',
			'devflare deploy --prod --dry-run [--config <path>]',
			'devflare deploy --preview <name> --dry-run [--config <path>]',
			'devflare deploy --preview --dry-run [--config <path>]'
		],
		description: [
			'Deploy requires an explicit target: production via `--prod` / `--production`, or preview via `--preview`.',
			'Named preview deploys such as `--preview next` or `--preview pr-1` target `config.env.preview`, provision preview-scoped resources automatically, and deploy dedicated preview-scope Workers when your config is wired for them. Bare `--preview` keeps the same-worker preview upload flow and can still use `--branch-name` or CI/git metadata for preview-aware naming.',
			'Production and named preview deploys also provision missing deploy-time resources such as KV namespaces, D1 databases, R2 buckets, and Queues when Devflare has enough information to create them.'
		],
		options: [
			entry('--prod', 'Deploy to the production environment explicitly'),
			entry('--production', 'Long-form alias for --prod'),
			entry('--preview', 'Deploy a same-worker preview upload'),
			entry('--preview <name>', 'Deploy a named preview scope such as `next` or `pr-1`'),
			entry('--config <path>', 'Use a specific devflare config file'),
			entry(
				'--build <path>',
				'Reuse an existing build artifact such as `.devflare/build` or `.wrangler/deploy/config.json` instead of rebuilding'
			),
			entry(
				'--env <name>',
				'Usually unnecessary because the explicit target already pins production vs preview. If you pass it, it must match that target'
			),
			entry('--dry-run', 'Print the synthesized Wrangler config and skip the actual deployment'),
			entry(
				'--branch-name <branch>',
				'Provide explicit branch metadata for preview-aware naming when your workflow needs it'
			),
			entry('--message <text>', 'Attach an explicit Wrangler deployment/version message'),
			entry('--tag <text>', 'Attach an explicit Wrangler version tag'),
			entry(
				'--percentage <n>',
				'Production gradual rollout: upload a new version and route n% (0-100) of traffic to it via `wrangler versions deploy`'
			),
			entry(
				'--version <id>',
				'With --percentage, the currently-live version id that keeps the remaining traffic (otherwise Wrangler distributes it)'
			),
			entry(
				'--secrets-file <path>',
				"Upload the secrets in this file (JSON or `.env` format) with the version, through Wrangler's option of the same name"
			),
			entry('--debug', 'Print stack traces when deployment orchestration fails')
		],
		examples: [
			entry('devflare deploy --prod', 'Deploy explicitly to production'),
			entry(
				'devflare deploy --prod --build .devflare/build',
				'Deploy a previously built artifact without rebuilding the package'
			),
			entry(
				'devflare deploy --production --message "Release"',
				'Deploy to production with an explicit deployment message'
			),
			entry(
				'devflare deploy --preview next',
				'Deploy the named `next` preview scope and provision preview-scoped resources automatically'
			),
			entry('devflare deploy --preview pr-1', 'Deploy the named `pr-1` preview scope directly'),
			entry(
				'devflare deploy --preview --branch-name feature-branch',
				'Upload a same-worker preview version with explicit branch metadata'
			),
			entry(
				'devflare deploy --preview next --dry-run',
				'Inspect the generated named-preview Wrangler config without deploying'
			),
			entry(
				'devflare deploy --prod --percentage 10',
				'Upload a new version and route 10% of production traffic to it (canary)'
			),
			entry(
				'devflare deploy --prod --secrets-file production.secrets.json',
				'Put code and secrets online as one version'
			)
		],
		notes: [
			'`devflare deploy` without an explicit target is rejected from the CLI so production and preview destinations stay unmistakable.',
			'`--percentage <n>` performs a Cloudflare gradual deployment: Devflare runs `wrangler versions upload` (no traffic shift) and then `wrangler versions deploy <new-version-id>@<n> --yes`, routing n% of production traffic to the new version. Pass `--version <id>` to keep the remaining traffic on a specific currently-live version; otherwise Wrangler distributes the rest. To advance an existing rollout (e.g. 10% → 50% → 100%) without re-uploading, drive `wrangler versions deploy` directly. `--percentage` is production-only and rejected with `--preview`.',
			'`--secrets-file <path>` works with every target. Devflare passes the path to Wrangler and never opens the file or prints a value. The upload only adds and replaces: a secret the file leaves out keeps its value, and so does one set to `null` in JSON, so deleting a line from the file does not remove the secret. Remove one with `wrangler secret delete <NAME> --name <worker>`. A bare `--preview` uploads to the production Worker itself, so give it no secrets that production must not inherit. In a `.env` file, quote a value that contains `#`.',
			'`--prod` / `--production` clear preview-scope environment overrides such as `DEVFLARE_PREVIEW_BRANCH` so production deploys stay pointed at stable Worker names.',
			'Named preview deploys automatically provision preview-scoped resources before building and deploying.',
			'When a build artifact still contains name-based bindings, deploy resolves or provisions the concrete Cloudflare resources and rewrites the generated Wrangler config with the IDs Wrangler requires.',
			'Plain `--preview` still uses Cloudflare preview uploads, so it cannot be the first-ever upload for a brand-new Worker, preview URLs remain limited for Workers that implement Durable Objects, and preview uploads do not apply Durable Object migrations.'
		]
	},
	{
		path: ['secrets'],
		summary: 'Manage local Secrets Store values',
		usage: [
			'devflare secrets --local --store <id> --name <name> --value <value>',
			'devflare secrets --local --store <id> --list',
			'devflare secrets --local --store <id> --name <name> --delete'
		],
		description: [
			'Writes, lists, and deletes local values for Secrets Store bindings used by dev, createTestContext(), and createOfflineEnv({ cwd }).',
			'The runtime side is read-only: Workers can read configured local values through the Secrets Store binding, but application code cannot mutate this file.'
		],
		options: [
			entry('--local', 'Use the project-local secret file instead of Cloudflare'),
			entry(
				'--store <id>',
				'Secrets Store ID, matching the Cloudflare account store ID when you have one'
			),
			entry('--name <name>', 'Secret name inside the store'),
			entry('--value <value>', 'Secret value to write locally'),
			entry('--list', 'List local secret names without printing values'),
			entry('--delete', 'Delete one local secret value')
		],
		examples: [
			entry(
				'devflare secrets --local --store store-123 --name api-token --value local-token',
				'Create or replace one local secret value'
			),
			entry('devflare secrets --local --store store-123 --list', 'List names in one local store'),
			entry(
				'devflare secrets --local --store store-123 --name api-token --delete',
				'Delete one local secret value'
			)
		],
		notes: [
			'Local values are stored in `.devflare/secrets.local.json`, which is ignored by the repository template.',
			'Command output prints store/name references only; it does not echo secret values.',
			'Runtime secrets are local-only here: set production secret values with `devflare deploy --secrets-file <path>`, `wrangler secret put` or the Cloudflare dashboard. This command never sends secret values to Cloudflare, and without `--secrets-file` deploy emits Secrets Store references only.'
		]
	},
	{
		path: ['types'],
		summary: 'Generate TypeScript bindings from your config',
		usage: ['devflare types [--config <path>] [--output <path>] [--debug]'],
		description: [
			'Generates `env.d.ts`-style bindings for KV, D1, R2, Durable Objects, Queues, service bindings, vars, and secrets.',
			'Devflare also discovers entrypoints and cross-worker Durable Objects so service RPC bindings can stay strongly typed.'
		],
		options: [
			entry('--config <path>', 'Use a specific devflare config file'),
			entry('--output <path>', 'Write generated types to a custom path (defaults to `env.d.ts`)'),
			entry('--debug', 'Print stack traces when type generation fails')
		],
		examples: [
			entry('devflare types', 'Generate `env.d.ts` next to the current project'),
			entry(
				'devflare types --output src/generated/env.d.ts',
				'Write generated bindings to a custom file'
			)
		],
		notes: [
			'Type discovery respects configured file patterns and falls back to the default Durable Object and entrypoint glob patterns.',
			'Re-run this command after adding or renaming bindings, Durable Objects, or cross-worker service references.'
		]
	},
	{
		path: ['doctor'],
		summary: 'Check project configuration',
		usage: ['devflare doctor [--config <path>] [--scope <all|local|deploy>]'],
		description: [
			'Checks for a loadable devflare config, package.json, TypeScript config, Vite integration, and generated Wrangler artifacts.',
			'Useful when a project feels cursed but not cursed enough to throw a clear error yet.'
		],
		options: [
			entry(
				'--config <path>',
				'Check a specific config path instead of the default resolution path'
			),
			entry(
				'--scope <all|local|deploy>',
				'Choose local-only checks, deploy-readiness checks, or both (defaults to all)'
			)
		],
		examples: [
			entry('devflare doctor', 'Run diagnostics for the current package'),
			entry(
				'devflare doctor --scope local',
				'Skip deploy artifact readiness checks during local-only development'
			),
			entry('devflare doctor --config apps/docs/devflare.config.ts', 'Check a specific config file')
		],
		notes: [
			'Warnings still return exit code 0; hard failures return exit code 1.',
			'The command reports whether generated `.devflare` and `.wrangler/deploy` artifacts already exist.',
			'`@cloudflare/vite-plugin` is optional for Devflare Vite/SvelteKit projects unless your own Vite config calls that plugin directly.'
		]
	},
	{
		path: ['config'],
		summary: 'Print resolved Devflare or Wrangler config',
		usage: [
			'devflare config [print] [--config <path>] [--env <name>] [--phase <build|local|deploy>] [--local] [--format <devflare|wrangler>]'
		],
		description: [
			'Loads the effective config and prints it as JSON.',
			'Use `--format wrangler` when you want to inspect the exact Wrangler-compatible config Devflare will emit.',
			'Use `--phase local` or `--local` for offline local-runtime inspection without resolving Cloudflare account resource names.'
		],
		subcommands: [entry('print', 'Print the resolved config (default subcommand)')],
		options: [
			entry('--config <path>', 'Use a specific devflare config file'),
			entry('--env <name>', 'Resolve `config.env[name]` before printing'),
			entry(
				'--phase <build|local|deploy>',
				'Choose build/offline, local-runtime, or deploy resource resolution (defaults to deploy)'
			),
			entry('--local', 'Shortcut for --phase local'),
			entry(
				'--format <devflare|wrangler>',
				'Choose whether to print raw Devflare config or compiled Wrangler JSON'
			)
		],
		examples: [
			entry('devflare config', 'Print the resolved Devflare config as JSON'),
			entry(
				'devflare config --phase local --format wrangler',
				'Print local-runtime Wrangler JSON without Cloudflare account lookups'
			),
			entry('devflare config --env preview', 'Print the preview environment config'),
			entry('devflare config print --format wrangler', 'Print the compiled Wrangler config JSON')
		],
		notes: [
			'`print` is the default subcommand, so `devflare config` and `devflare config print` behave the same.',
			'Deploy phase remains the default for backwards compatibility; local and build phases are offline-friendly inspection modes.'
		]
	},
	{
		path: ['config', 'print'],
		summary: 'Print the resolved config',
		usage: [
			'devflare config print [--config <path>] [--env <name>] [--phase <build|local|deploy>] [--local] [--format <devflare|wrangler>]'
		],
		description: [
			'Equivalent to `devflare config`, but spelled out explicitly when you want the subcommand in scripts or docs.'
		],
		options: [
			entry('--config <path>', 'Use a specific devflare config file'),
			entry('--env <name>', 'Resolve `config.env[name]` before printing'),
			entry(
				'--phase <build|local|deploy>',
				'Choose build/offline, local-runtime, or deploy resource resolution (defaults to deploy)'
			),
			entry('--local', 'Shortcut for --phase local'),
			entry('--format <devflare|wrangler>', 'Choose Devflare JSON or compiled Wrangler JSON output')
		],
		examples: [
			entry('devflare config print --format wrangler', 'Print the compiled Wrangler config'),
			entry(
				'devflare config print --local --format wrangler',
				'Print the local-runtime Wrangler config without account lookups'
			)
		]
	},
	{
		path: ['login'],
		summary: 'Authenticate with Cloudflare via Wrangler',
		usage: ['devflare login [--force]'],
		description: [
			'Uses Wrangler login under the hood, then reports the resolved primary or configured account context.'
		],
		options: [
			entry(
				'--force',
				'Open Wrangler login even when Devflare already sees an authenticated session'
			)
		],
		examples: [
			entry('devflare login', 'Authenticate only when needed'),
			entry('devflare login --force', 'Re-open Wrangler login even if already authenticated')
		],
		notes: [
			'If you are already authenticated and omit `--force`, Devflare will reuse the current credentials instead of reopening login.'
		]
	},
	{
		path: ['help'],
		summary: 'Show command overview or command-specific help',
		usage: ['devflare help', 'devflare help <command> [subcommand]'],
		description: [
			'Prints the root command overview or the detailed help page for a specific command path.'
		],
		examples: [
			entry('devflare help', 'Show the root command overview'),
			entry('devflare help previews', 'Show the detailed previews help page'),
			entry(
				'devflare help previews cleanup',
				'Show nested help for a preview subcommand when available'
			)
		],
		notes: [
			'`devflare <command> --help` resolves to the same detailed help page as `devflare help <command>`.'
		]
	},
	{
		path: ['version'],
		summary: 'Show the installed devflare version',
		usage: ['devflare version', 'devflare --version'],
		description: ['Prints the installed package version and exits.'],
		examples: [
			entry('devflare version', 'Show the installed version'),
			entry('devflare --version', 'Show the installed version using the global flag')
		]
	}
]

export const CORE_COMMANDS = COMMANDS
