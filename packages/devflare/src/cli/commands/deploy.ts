// =============================================================================
// Deploy Command: deploy to Cloudflare
// =============================================================================

import type { ConsolaInstance } from 'consola'
import { join } from 'pathe'
import { getWorkersSubdomain } from '../../cloudflare/account'
import { reconcilePreviewRegistry } from '../../cloudflare/preview-registry'
import {
	compileBuildConfig,
	compileConfig,
	loadConfig,
	prepareConfigResourcesForDeploy
} from '../../config'
import { stringifyConfig } from '../../config/compiler'
import { ZoneProvisionError, type ZoneProvisionResult } from '../../config/deploy-zones'
import { resolveConfigEnvVarsForEnvironment } from '../../config/env-vars-for-environment'
import { generatedDir } from '../../utils/generated-dir'
import { getDependencies } from '../dependencies'
import { applyDeploymentStrategy, describeDeploymentStrategy } from '../deploy-strategy'
import {
	applyResolvedDeployTarget,
	resolveDeployTarget,
	withTemporaryEnvironment
} from '../deploy-target'
import { buildGradualDeployInvocation, parseDeployPercentage } from '../gradual-deploy'
import type { CliOptions, CliResult, ParsedArgs } from '../index'
import {
	formatWorkersDevUrl,
	mergeParsedWranglerDeployOutputs,
	parseWranglerDeployOutput,
	parseWranglerStructuredOutput
} from '../preview'
import { createCliTheme, dim, green, logLine, yellow, yellowBold } from '../ui'
import { prepareBuildArtifacts } from './build-artifacts'
import { describeAfterUploadRoutingFailure, describeRoutesNotSet } from './deploy/after-upload'
import { inferRecordSource, writeDeployResultMetadata } from './deploy/metadata'
import {
	prepareDeployConfig,
	resolveBuildArtifactConfigPath,
	summarizeDeployResourceNames
} from './deploy/prepare'
import { resolveLocalWranglerExecutable } from './deploy/runtime'
import { describeUploadedSecrets, resolveSecretsFile } from './deploy/secrets-file'
import {
	describeMissingUploadEvidence,
	endedAfterUpload,
	readWranglerUploadReport,
	type WranglerUploadKind
} from './deploy/upload-evidence'
import {
	normalizeCloudflareAccountId,
	resolveDeployAccountId,
	resolveVersionIdFromCurrentProductionDeployment,
	resolveVersionIdFromLatestProductionDeployment,
	resolveVersionIdFromLatestWorkerVersion,
	shouldRequireFreshProductionDeployment,
	shouldVerifyDeployControlPlane,
	verifyDeployControlPlane
} from './deploy/verification'

export async function runDeployCommand(
	parsed: ParsedArgs,
	logger: ConsolaInstance,
	options: CliOptions
): Promise<CliResult> {
	let deployTarget = {
		mode: 'implicit',
		envOverrides: {}
	} as ReturnType<typeof resolveDeployTarget>
	let resolvedParsed = parsed
	const cwd = options.cwd || process.cwd()
	let configPath: string | undefined
	let environment: string | undefined
	let dryRun = false
	let preview = false
	let branchName: string | undefined
	let deployMessage: string | undefined
	let deployTag: string | undefined
	let previewScopeName: string | undefined
	let rolloutPercentage: number | undefined
	let rolloutPreviousVersionId: string | undefined
	let requireFreshProductionDeployment = false
	let secretsFilePath: string | undefined
	let resolvedPreviewScopeName = process.env.DEVFLARE_PREVIEW_BRANCH?.trim() || undefined
	const theme = createCliTheme(parsed.options)

	logLine(logger)
	logLine(logger, `${yellowBold('deploy', theme)} ${dim('Shipping to Cloudflare', theme)}`)

	try {
		deployTarget = resolveDeployTarget(parsed, {
			requireExplicitTarget: options.requireExplicitDeployTarget === true
		})
		resolvedParsed = applyResolvedDeployTarget(parsed, deployTarget)
		configPath = resolvedParsed.options.config as string | undefined
		environment = resolvedParsed.options.env as string | undefined
		dryRun = resolvedParsed.options['dry-run'] === true
		preview = deployTarget.mode === 'preview-upload'
		branchName = resolvedParsed.options['branch-name'] as string | undefined
		deployMessage = resolvedParsed.options.message as string | undefined
		deployTag = resolvedParsed.options.tag as string | undefined
		rolloutPercentage = parseDeployPercentage(resolvedParsed.options.percentage)
		rolloutPreviousVersionId =
			typeof resolvedParsed.options.version === 'string'
				? resolvedParsed.options.version.trim() || undefined
				: undefined
		if (rolloutPercentage !== undefined && deployTarget.mode !== 'production') {
			throw new Error(
				'--percentage is a production gradual rollout and is only valid with an explicit production target. Run `devflare deploy --prod --percentage <n>` (it cannot be combined with --preview or a named/branch preview deploy).'
			)
		}
		previewScopeName = branchName?.trim() || deployTarget.previewScopeRaw || undefined
		resolvedPreviewScopeName =
			previewScopeName || process.env.DEVFLARE_PREVIEW_BRANCH?.trim() || undefined
		requireFreshProductionDeployment = !preview && shouldRequireFreshProductionDeployment()
		secretsFilePath = await resolveSecretsFile(
			resolvedParsed.options,
			cwd,
			(await getDependencies()).fs
		)

		return await withTemporaryEnvironment(deployTarget.envOverrides, async () => {
			resolvedPreviewScopeName =
				previewScopeName || process.env.DEVFLARE_PREVIEW_BRANCH?.trim() || undefined
			if (dryRun) {
				const rawConfig = await loadConfig({ cwd, configFile: configPath })
				const config = await resolveConfigEnvVarsForEnvironment(rawConfig, {
					cwd,
					configPath,
					environment,
					mode: 'build'
				})
				const deploymentStrategy = applyDeploymentStrategy(config, {
					environment,
					preview,
					branchName,
					previewBranch: process.env.DEVFLARE_PREVIEW_BRANCH
				})
				const wranglerConfig = compileBuildConfig(deploymentStrategy.config, undefined, {
					alreadyResolved: true
				})

				logLine(logger, `${yellow('dry run', theme)} ${dim('Skipping actual deployment', theme)}`)
				if (rolloutPercentage !== undefined) {
					logLine(
						logger,
						dim(
							`Would upload a new Worker version and route ${rolloutPercentage}% of production traffic to it via \`wrangler versions deploy\`${
								rolloutPreviousVersionId
									? `, keeping ${100 - rolloutPercentage}% on version ${rolloutPreviousVersionId}`
									: ''
							}.`,
							theme
						)
					)
				}
				if (secretsFilePath) {
					logLine(
						logger,
						dim(`Would upload the secrets in ${secretsFilePath} with the version.`, theme)
					)
				}
				const deploymentStrategyMessage = describeDeploymentStrategy(deploymentStrategy)
				if (deploymentStrategyMessage) {
					logLine(logger, dim(deploymentStrategyMessage, theme))
				}
				logLine(logger, dim('Would deploy with wrangler config:', theme))
				logLine(logger, stringifyConfig(wranglerConfig))

				// C6 — also render the resolved view (post-resource-resolution).
				// Best-effort: if no Cloudflare credentials or the account
				// cannot be reached, fall back to the build-config view above.
				try {
					const describeResult = await prepareConfigResourcesForDeploy(deploymentStrategy.config, {
						environment,
						describeOnly: true
					})
					// Resource preparation merges `env.<name>` again from the section the merged config still
					// carries. That section's vars are unresolved descriptors, so keep the `vars` resolved above.
					const resolvedWranglerConfig = compileConfig({
						...describeResult.config,
						vars: deploymentStrategy.config.vars
					})
					logLine(
						logger,
						dim('Resolved view (would-create placeholders for missing resources):', theme)
					)
					logLine(logger, stringifyConfig(resolvedWranglerConfig))
					// The routes a real deploy writes only after the upload. Describe-only preparation bound
					// this step to its stubbed API, so running it here reads live state and writes nothing.
					const afterUpload: ZoneProvisionResult = { created: [], existing: [], warnings: [] }
					await describeResult.afterUpload?.provision(afterUpload)
					const wouldCreate = [
						...describeResult.created.kv.map((n) => `KV: ${n}`),
						...describeResult.created.d1.map((n) => `D1: ${n}`),
						...describeResult.created.r2.map((n) => `R2: ${n}`),
						...describeResult.created.queues.map((n) => `Queue: ${n}`),
						...describeResult.created.vectorize.map((n) => `Vectorize: ${n}`),
						...describeResult.created.hyperdrive.map((n) => `Hyperdrive: ${n}`),
						// Already zone-qualified, so no prefix. Vectorize and Hyperdrive were simply MISSING from
						// this list — both are resolve-only, so they can never appear in `created` and the omission
						// was invisible; included now so the next resolve-only family does not inherit the gap.
						...describeResult.created.zones,
						...describeResult.created.subscriptions,
						...afterUpload.created.map((label) => `${label} — after the upload`)
					]
					if (wouldCreate.length > 0) {
						logLine(logger, dim(`Would create:\n  - ${wouldCreate.join('\n  - ')}`, theme))
					}
				} catch (describeErr) {
					// → KEY: a CONFIG error is not a missing credential. This catch exists so a dry-run on a
					//   machine with no Cloudflare auth still prints the build view, and downgrading to a dim
					//   note is right for that. It is wrong for a `ZoneProvisionError`, which is the deploy
					//   telling you it WILL fail — reporting success there defeats the one job a dry run has.
					if (describeErr instanceof ZoneProvisionError) {
						throw describeErr
					}

					logLine(
						logger,
						dim(`(resolved view unavailable: ${(describeErr as Error).message})`, theme)
					)
				}
				return { exitCode: 0 }
			}

			const deps = await getDependencies()
			const requestedBuildPath = resolvedParsed.options.build as string | undefined
			const buildConfigPath = requestedBuildPath
				? await resolveBuildArtifactConfigPath(requestedBuildPath, cwd)
				: (await prepareBuildArtifacts(resolvedParsed, logger, options)).deployConfigPath
			const prepared = await prepareDeployConfig({
				cwd,
				configPath,
				environment,
				buildConfigPath,
				preview,
				branchName,
				logger,
				force: resolvedParsed.options.force === true
			})

			const createdPreviewResourcesSummary = prepared.previewScopedResources
				? summarizeDeployResourceNames(prepared.previewScopedResources.created)
				: null
			if (createdPreviewResourcesSummary) {
				logLine(logger, `Provisioned preview-scoped resources: ${createdPreviewResourcesSummary}`)
			}

			const existingPreviewResourcesSummary = prepared.previewScopedResources
				? summarizeDeployResourceNames(prepared.previewScopedResources.existing)
				: null
			if (existingPreviewResourcesSummary) {
				logLine(logger, `Reused preview-scoped resources: ${existingPreviewResourcesSummary}`)
			}

			const createdDeployResourcesSummary = summarizeDeployResourceNames(
				prepared.deployResources.created
			)
			if (createdDeployResourcesSummary) {
				logLine(logger, `Provisioned deploy resources: ${createdDeployResourcesSummary}`)
			}

			const existingDeployResourcesSummary = summarizeDeployResourceNames(
				prepared.deployResources.existing
			)
			if (existingDeployResourcesSummary) {
				logLine(logger, `Reused deploy resources: ${existingDeployResourcesSummary}`)
			}

			for (const warning of prepared.previewScopedResources?.warnings ?? []) {
				logger.warn(warning)
			}

			for (const warning of prepared.deployResources.warnings) {
				logger.warn(warning)
			}

			if (requestedBuildPath) {
				logLine(logger, `${dim('build', theme)} ${green(buildConfigPath, theme)}`)
			}

			logLine(logger, `${dim('worker', theme)} ${green(prepared.config.name, theme)}`)
			const localWranglerExecutable = await resolveLocalWranglerExecutable(cwd, deps.fs)

			const isBranchScopedPreviewDeployment =
				!preview &&
				environment === 'preview' &&
				typeof resolvedPreviewScopeName === 'string' &&
				resolvedPreviewScopeName.length > 0

			if (preview) {
				logger.warn('Cloudflare preview uploads cannot be the first upload for a brand-new Worker.')
				if (
					prepared.config.bindings?.durableObjects &&
					Object.keys(prepared.config.bindings.durableObjects).length > 0
				) {
					logger.warn(
						'Cloudflare does not currently generate preview URLs for Workers that implement Durable Objects.'
					)
				}
				if (prepared.config.migrations && prepared.config.migrations.length > 0) {
					logger.warn(
						'Cloudflare versions upload does not currently support Durable Object migrations.'
					)
				}
			}

			// A production percentage rollout uploads an inactive version first
			// (no traffic shift) and then splits traffic with `wrangler versions
			// deploy` once the new version id is known.
			const usePercentageRollout =
				!preview && !isBranchScopedPreviewDeployment && rolloutPercentage !== undefined
			const uploadVersionOnly = preview || usePercentageRollout

			// Deploy with wrangler
			logLine(
				logger,
				dim(
					preview
						? 'Uploading preview version with Wrangler…'
						: usePercentageRollout
							? 'Uploading new Worker version with Wrangler…'
							: 'Deploying with Wrangler…',
					theme
				)
			)
			const deployStartedAt = new Date()

			const wranglerOutputDirectory = generatedDir(cwd)
			const wranglerOutputFilePath = join(
				wranglerOutputDirectory,
				`wrangler-output-${Date.now()}-${process.pid}.ndjson`
			)
			await deps.fs.mkdir(wranglerOutputDirectory, { recursive: true })

			const wranglerCommand = localWranglerExecutable ? 'node' : 'bunx'
			const wranglerArgs = uploadVersionOnly
				? localWranglerExecutable
					? [localWranglerExecutable, 'versions', 'upload']
					: ['wrangler', 'versions', 'upload']
				: localWranglerExecutable
					? [localWranglerExecutable, 'deploy']
					: ['wrangler', 'deploy']

			wranglerArgs.push('--config', prepared.deployConfigPath)

			if (deployMessage?.trim()) {
				wranglerArgs.push('--message', deployMessage.trim())
			}

			if (deployTag?.trim()) {
				wranglerArgs.push('--tag', deployTag.trim())
			}

			if (secretsFilePath) {
				wranglerArgs.push('--secrets-file', secretsFilePath)
			}

			// → KEY: `inherit` keeps Wrangler's live upload/asset progress in front
			//   of the user, and Devflare does not need the stream to diagnose the
			//   run: `WRANGLER_OUTPUT_FILE_PATH` below is a machine-readable record
			//   of the same run, written by Wrangler for exactly this purpose. The
			//   consequence is that `deployProc.stdout`/`stderr` are undefined on
			//   this path, so the console parse further down carries nothing in
			//   production — it only ever sees output from a caller that injected a
			//   capturing process runner.
			const deployProc = await deps.exec.exec(wranglerCommand, wranglerArgs, {
				cwd,
				stdio: 'inherit',
				// Judged below, together with what Wrangler wrote down.
				reject: false,
				env: {
					...process.env,
					WRANGLER_OUTPUT_FILE_PATH: wranglerOutputFilePath,
					FORCE_COLOR: process.env.FORCE_COLOR ?? '0'
				}
			})

			let structuredOutput = ''
			try {
				structuredOutput = (await deps.fs.readFile(wranglerOutputFilePath, 'utf8')) as string
			} catch {
				structuredOutput = ''
			} finally {
				try {
					await deps.fs.unlink(wranglerOutputFilePath)
				} catch {
					// Ignore cleanup failures.
				}
			}

			const parsedConsoleOutput = parseWranglerDeployOutput(
				[deployProc.stdout, deployProc.stderr]
					.filter((value): value is string => typeof value === 'string' && value.length > 0)
					.join('\n')
			)
			const parsedStructuredOutput = structuredOutput
				? parseWranglerStructuredOutput(structuredOutput)
				: { urls: [], versionId: undefined, previewUrl: undefined }
			const parsedOutput = mergeParsedWranglerDeployOutputs(
				parsedConsoleOutput,
				parsedStructuredOutput
			)
			const uploadKind: WranglerUploadKind = uploadVersionOnly ? 'version-upload' : 'deploy'
			const uploadReport = readWranglerUploadReport(structuredOutput, uploadKind)
			const workersDevUrl = parsedOutput.urls.find((url) => url.includes('workers.dev'))
			const configuredAccountId =
				normalizeCloudflareAccountId(prepared.config.accountId) ??
				normalizeCloudflareAccountId(process.env.CLOUDFLARE_ACCOUNT_ID)
			let resolvedAccountId = configuredAccountId
			let didAttemptAccountResolution = false
			const versionRecoveryDiagnostics: string[] = []
			const ensureResolvedAccountId = async (): Promise<string | undefined> => {
				if (resolvedAccountId || didAttemptAccountResolution) {
					return resolvedAccountId
				}

				didAttemptAccountResolution = true
				resolvedAccountId = await resolveDeployAccountId(undefined)
				return resolvedAccountId
			}
			let resolvedVersionId = parsedOutput.versionId
			let resolvedPreviewUrl = parsedOutput.previewUrl
			let loggedVersionId = false
			let verificationNote: string | undefined

			const persistDeployMetadata = async (input: {
				status: 'success' | 'failure'
				exitCode: number
				error?: string
			}): Promise<void> => {
				await writeDeployResultMetadata({
					status: input.status,
					exitCode: input.exitCode,
					workerName: prepared.config.name,
					preview,
					branchScopedPreview: isBranchScopedPreviewDeployment,
					previewScope: resolvedPreviewScopeName,
					versionId: resolvedVersionId,
					previewUrl: resolvedPreviewUrl,
					workersDevUrl,
					verificationNote,
					outputUrls: parsedOutput.urls,
					structuredOutput,
					...(input.error ? { error: input.error } : {})
				})
			}

			// → KEY: Email Routing to a Worker waits for the upload, because Cloudflare refuses a route
			//   naming a Worker that does not exist yet. `runAfterUpload` is called once the upload is
			//   PROVEN — after the traffic split for a percentage rollout, or before refusing a reused
			//   live version, since the Worker exists there too — and every exit that stops short of it
			//   names the routes it left unset (`routesNotSet`). A version-only upload runs it as well:
			//   the script exists once any version is uploaded, and preparation has already reconciled
			//   the zone's other routes. A preview has no zone work, so no step at all.
			const afterUpload = prepared.deployResources.afterUpload
			let afterUploadSettled = false
			const routesNotSet = (reason: string): string =>
				describeRoutesNotSet(afterUploadSettled ? [] : afterUpload?.routes, reason)
			const runAfterUpload = async (): Promise<CliResult | undefined> => {
				if (!afterUpload || afterUploadSettled) return undefined
				afterUploadSettled = true

				const routed: ZoneProvisionResult = { created: [], existing: [], warnings: [] }
				logLine(logger, dim('Pointing Email Routing at the uploaded Worker…', theme))
				try {
					await afterUpload.provision(routed)
				} catch (error) {
					const failure = describeAfterUploadRoutingFailure({
						workerName: prepared.config.name,
						versionId: resolvedVersionId,
						error,
						progress: routed
					})
					await persistDeployMetadata({ status: 'failure', exitCode: 1, error: failure })
					logger.error(failure)
					return { exitCode: 1, output: structuredOutput }
				}

				if (routed.created.length > 0) {
					logLine(logger, `Provisioned after the upload: ${routed.created.join(', ')}`)
				}
				if (routed.existing.length > 0) {
					logLine(logger, `Reused after the upload: ${routed.existing.join(', ')}`)
				}
				for (const warning of routed.warnings) {
					logger.warn(warning)
				}
				return undefined
			}

			if (endedAfterUpload(deployProc.exitCode, uploadReport)) {
				logger.warn(
					`Wrangler recorded version ${uploadReport.uploadedVersionId} as uploaded and then ended with code ${deployProc.exitCode}. The record counts: on Windows, Node can abort while a program that is done is closing.`
				)
			} else if (deployProc.exitCode !== 0) {
				const notSet = routesNotSet('the upload failed')
				const reason =
					uploadReport.commandFailure ??
					(deployProc.stderr.trim() || `Wrangler ended with code ${deployProc.exitCode}`)
				await persistDeployMetadata({
					status: 'failure',
					exitCode: 1,
					error: `${deployProc.stderr || deployProc.stdout || reason}${notSet}`
				})
				logger.error(`Deployment failed: ${reason}${notSet ? `.${notSet}` : ''}`)
				return { exitCode: 1, output: structuredOutput }
			}

			if (!preview && !resolvedVersionId && !isBranchScopedPreviewDeployment) {
				resolvedAccountId = await ensureResolvedAccountId()
			}

			if (isBranchScopedPreviewDeployment && !resolvedPreviewUrl) {
				resolvedAccountId = await ensureResolvedAccountId()
			}

			if (isBranchScopedPreviewDeployment && !resolvedPreviewUrl && resolvedAccountId) {
				const workersSubdomain = await getWorkersSubdomain(resolvedAccountId)
				if (workersSubdomain) {
					resolvedPreviewUrl = formatWorkersDevUrl(prepared.config.name, workersSubdomain)
				}
			}

			if (!resolvedVersionId && resolvedAccountId) {
				try {
					resolvedVersionId = await resolveVersionIdFromLatestWorkerVersion({
						accountId: resolvedAccountId,
						workerName: prepared.config.name,
						preview: preview || isBranchScopedPreviewDeployment,
						deployedAfter: deployStartedAt
					})

					logger.success(`Version ID: ${resolvedVersionId}`)
					loggedVersionId = true
					logLine(logger, dim('Resolved version id from Cloudflare version metadata', theme))
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					versionRecoveryDiagnostics.push(`version lookup: ${message}`)
				}
			}

			if (isBranchScopedPreviewDeployment && !resolvedVersionId && resolvedAccountId) {
				try {
					const fallbackDeployment = await resolveVersionIdFromLatestProductionDeployment({
						accountId: resolvedAccountId,
						workerName: prepared.config.name,
						deployedAfter: deployStartedAt
					})

					resolvedVersionId = fallbackDeployment.versionId
					logger.success(`Version ID: ${resolvedVersionId}`)
					loggedVersionId = true
					logLine(
						logger,
						dim(
							`Resolved version id from Cloudflare deployment ${fallbackDeployment.deploymentId}`,
							theme
						)
					)
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					versionRecoveryDiagnostics.push(`deployment lookup: ${message}`)
				}
			}

			// Deployment-based fallbacks resolve the id from the live/current
			// deployment, which is the OLD version when a percentage rollout has
			// only uploaded an inactive version (no deployment yet). For a rollout
			// the freshly-uploaded version must come from the version-list path
			// above, so these deployment fallbacks are skipped to avoid rolling
			// out the wrong (current) version.
			if (
				!preview &&
				!isBranchScopedPreviewDeployment &&
				!usePercentageRollout &&
				!resolvedVersionId &&
				resolvedAccountId
			) {
				try {
					const fallbackDeployment = await resolveVersionIdFromLatestProductionDeployment({
						accountId: resolvedAccountId,
						workerName: prepared.config.name,
						deployedAfter: deployStartedAt
					})

					resolvedVersionId = fallbackDeployment.versionId
					logger.success(`Version ID: ${resolvedVersionId}`)
					loggedVersionId = true
					logLine(
						logger,
						dim(
							`Resolved version id from Cloudflare deployment ${fallbackDeployment.deploymentId}`,
							theme
						)
					)
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					versionRecoveryDiagnostics.push(`deployment lookup: ${message}`)
					// Fall back to the existing verification error below when Cloudflare does not
					// expose a fresh deployment with version metadata yet.
				}
			}

			if (
				!preview &&
				!isBranchScopedPreviewDeployment &&
				!usePercentageRollout &&
				!resolvedVersionId &&
				resolvedAccountId
			) {
				try {
					const currentDeployment = await resolveVersionIdFromCurrentProductionDeployment({
						accountId: resolvedAccountId,
						workerName: prepared.config.name
					})

					resolvedVersionId = currentDeployment.versionId
					logger.success(`Version ID: ${resolvedVersionId}`)
					loggedVersionId = true
					const reuseMessage = `Cloudflare did not expose a fresh deployment or version after verification retries, and the current active deployment ${currentDeployment.deploymentId} still points at version ${resolvedVersionId}. This usually means the built Worker code and configuration were unchanged, so Cloudflare kept the existing live version.`
					verificationNote = reuseMessage

					if (requireFreshProductionDeployment) {
						// The Worker exists — the live version proves it — so its Email Routing is set
						// BEFORE refusing. Otherwise a deploy that only added a worker rule (which changes
						// nothing Wrangler uploads, so the version is always reused) could never set it.
						const routingFailure = await runAfterUpload()
						if (routingFailure) return routingFailure

						await persistDeployMetadata({
							status: 'failure',
							exitCode: 1,
							error: reuseMessage
						})
						logger.error(
							`Deployment verification failed: ${reuseMessage} This run requires a fresh production deployment, so Devflare is treating the reused live version as a failure.`
						)
						return { exitCode: 1, output: structuredOutput }
					}

					logger.warn(`Deployment verification note: ${reuseMessage}`)
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					versionRecoveryDiagnostics.push(`current production deployment: ${message}`)
				}
			}

			if (resolvedVersionId && !loggedVersionId) {
				logger.success(`Version ID: ${resolvedVersionId}`)
			}

			if (isBranchScopedPreviewDeployment && !resolvedPreviewUrl && resolvedAccountId) {
				const workersSubdomain = await getWorkersSubdomain(resolvedAccountId)
				if (workersSubdomain) {
					resolvedPreviewUrl = formatWorkersDevUrl(prepared.config.name, workersSubdomain)
				}
			}

			if ((preview || isBranchScopedPreviewDeployment) && resolvedPreviewUrl) {
				logLine(logger, `Preview URL: ${resolvedPreviewUrl}`)
			}

			// → KEY: a deploy may only report success when something OBSERVED the
			//   upload, and the version id is that observation — it comes from
			//   Wrangler's own structured output, or from one of the Cloudflare
			//   lookups above (the reused-live-version branch included, which is a
			//   legitimate unchanged-bundle deploy and does resolve an id).
			//   Reaching here without one means nothing saw an upload, and saying
			//   "Deployed successfully!" there is how a Worker that does not exist
			//   on the account gets a green deploy and a green CI job.
			//   Ungated on purpose: DEVFLARE_VERIFY_DEPLOYMENT opts in to the extra
			//   control-plane round-trips below, never to being told the truth
			//   about whether anything shipped.
			if (!resolvedVersionId) {
				const evidence = describeMissingUploadEvidence({
					workerName: prepared.config.name,
					kind: uploadKind,
					report: uploadReport,
					accountResolved: Boolean(resolvedAccountId),
					recoveryDiagnostics: versionRecoveryDiagnostics
				})
				// A percentage rollout leaves traffic un-split as well as unproven,
				// so it owes the operator the extra half of the story.
				const failure = `${
					usePercentageRollout
						? `${evidence} The ${rolloutPercentage}% gradual rollout was not started; re-run \`devflare deploy --prod --percentage ${rolloutPercentage}\`, or split traffic manually with \`wrangler versions deploy\`.`
						: evidence
				}${routesNotSet('no upload could be proven')}`
				await persistDeployMetadata({
					status: 'failure',
					exitCode: 1,
					error: failure
				})
				logger.error(`Deployment verification failed: ${failure}`)
				return { exitCode: 1, output: structuredOutput }
			}

			if (versionRecoveryDiagnostics.length > 0) {
				// Collected while falling back and, before this line existed, never
				// shown — so a deploy that only just recovered looked identical to
				// one that never needed to.
				logLine(
					logger,
					dim(
						`Version lookups that failed before this deploy was proven: ${versionRecoveryDiagnostics.join(' | ')}`,
						theme
					)
				)
			}

			if (shouldVerifyDeployControlPlane()) {
				resolvedAccountId = await ensureResolvedAccountId()

				if (!resolvedAccountId) {
					const notSet = routesNotSet('the upload could not be verified')
					await persistDeployMetadata({
						status: 'failure',
						exitCode: 1,
						error: `Devflare could not resolve a Cloudflare account id.${notSet}`
					})
					logger.error(
						`Deployment verification failed: Devflare could not resolve a Cloudflare account id. Pass cloudflare-account-id to the action or set accountId in devflare.config.ts.${notSet}`
					)
					return { exitCode: 1, output: structuredOutput }
				}

				try {
					await verifyDeployControlPlane({
						accountId: resolvedAccountId,
						workerName: prepared.config.name,
						versionId: resolvedVersionId,
						// A percentage rollout has only uploaded an inactive version
						// at this point — no deployment references it until the
						// `wrangler versions deploy` step below runs. Verify the
						// version exists (version-only check), like a preview upload;
						// the rollout step is the deployment and fails loudly on its
						// own if it does not succeed.
						preview: preview || usePercentageRollout,
						logger,
						theme
					})
				} catch (error) {
					const message = `${error instanceof Error ? error.message : String(error)}${routesNotSet(
						'the upload could not be verified'
					)}`
					await persistDeployMetadata({
						status: 'failure',
						exitCode: 1,
						error: message
					})
					logger.error(`Deployment verification failed: ${message}`)
					return { exitCode: 1, output: structuredOutput }
				}
			}

			if (usePercentageRollout) {
				const rolloutInvocation = buildGradualDeployInvocation(
					{
						versionId: resolvedVersionId,
						percentage: rolloutPercentage as number,
						previousVersionId: rolloutPreviousVersionId,
						workerName: prepared.config.name,
						message: deployMessage?.trim() || undefined
					},
					localWranglerExecutable
				)

				logLine(
					logger,
					dim(
						`Routing ${rolloutPercentage}% of production traffic to the new version with Wrangler…`,
						theme
					)
				)

				const rolloutProc = await deps.exec.exec(
					rolloutInvocation.command,
					rolloutInvocation.args,
					{
						cwd,
						stdio: 'inherit',
						env: {
							...process.env,
							FORCE_COLOR: process.env.FORCE_COLOR ?? '0'
						}
					}
				)

				if (rolloutProc.exitCode !== 0) {
					const notSet = routesNotSet('the traffic split failed')
					const rolloutError = `The new Worker version ${resolvedVersionId} was uploaded, but \`wrangler versions deploy\` failed to route ${rolloutPercentage}% of production traffic to it. Re-run the rollout, or split traffic manually with \`wrangler versions deploy\`.${notSet}`
					const wranglerOutput = rolloutProc.stderr || rolloutProc.stdout
					await persistDeployMetadata({
						status: 'failure',
						exitCode: 1,
						error: wranglerOutput ? `${wranglerOutput}${notSet}` : rolloutError
					})
					logger.error(rolloutError)
					return { exitCode: 1, output: structuredOutput }
				}

				logger.success(
					`Routed ${rolloutPercentage}% of production traffic to version ${resolvedVersionId}`
				)
			}

			const routingFailure = await runAfterUpload()
			if (routingFailure) return routingFailure

			if (resolvedAccountId) {
				const previewRegistryScope = isBranchScopedPreviewDeployment
					? deployTarget.previewScope
					: undefined
				const previewRegistryUrl =
					preview || isBranchScopedPreviewDeployment ? resolvedPreviewUrl : undefined

				try {
					await reconcilePreviewRegistry({
						accountId: resolvedAccountId,
						workerName: prepared.config.name,
						versionId: resolvedVersionId,
						previewScope: previewRegistryScope,
						previewUrl: previewRegistryUrl,
						branchName: resolvedPreviewScopeName,
						commitSha: process.env.GITHUB_SHA,
						source: inferRecordSource(),
						deploymentMessage: process.env.GITHUB_EVENT_NAME,
						logger
					})
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error)
					logger.warn(`Devflare preview registry sync failed: ${message}`)
				}
			}

			await persistDeployMetadata({
				status: 'success',
				exitCode: 0
			})
			logger.success('Deployed successfully!')
			if (secretsFilePath) {
				logLine(
					logger,
					dim(describeUploadedSecrets(secretsFilePath, prepared.config.name, preview), theme)
				)
			} else if (!preview && !isBranchScopedPreviewDeployment) {
				logLine(
					logger,
					dim(
						'Runtime secrets: set production secret values with `--secrets-file <path>`, ' +
							'`wrangler secret put` or the Cloudflare dashboard. Without `--secrets-file` ' +
							'Devflare sends no secret values to Cloudflare: `devflare secrets --local` manages ' +
							'local ones, and deploy emits Secrets Store references only.',
						theme
					)
				)
			}
			return { exitCode: 0, output: structuredOutput }
		})
	} catch (error) {
		await writeDeployResultMetadata({
			status: 'failure',
			exitCode: 1,
			preview,
			branchScopedPreview:
				!preview && environment === 'preview' && Boolean(resolvedPreviewScopeName),
			previewScope: resolvedPreviewScopeName,
			outputUrls: [],
			...(error instanceof Error ? { error: error.message } : { error: String(error) })
		})
		if (error instanceof Error) {
			logger.error('Deployment failed:', error.message)
			if (resolvedParsed.options.debug) {
				logger.error(error.stack)
			}
		}
		return { exitCode: 1 }
	}
}
