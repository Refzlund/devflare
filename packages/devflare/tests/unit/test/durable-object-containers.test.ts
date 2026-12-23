import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { brandAsLocalConfig } from '../../../src/config/resolve-phased'
import type { DevflareConfig } from '../../../src/config/schema'
import type { ContainerCommandResult, ContainerCommandRunner } from '../../../src/test/containers'
import {
	areLocalContainersDisabled,
	attachDurableObjectContainers,
	DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE,
	getDurableObjectBindingClassNames,
	localContainerImageTag,
	planLocalDurableObjectContainers,
	prepareLocalDurableObjectContainers,
	resolveEngineSocket,
	toMiniflareContainerOption
} from '../../../src/test/durable-object-containers'

const configDir = resolve('/project')

/** A config with one Durable Object-managed container and one default-policy one. */
function makeConfig(overrides: Partial<DevflareConfig> = {}): DevflareConfig {
	return brandAsLocalConfig({
		name: 'builder-worker',
		compatibilityDate: '2026-09-29',
		bindings: {
			durableObjects: {
				BUILDER: 'Builder',
				COUNTER: 'Counter',
				API: 'Api'
			}
		},
		containers: [
			{
				className: 'Builder',
				schedulingPolicy: 'durable_object',
				images: {
					base: {
						dockerfile: './container/Dockerfile',
						buildVars: { BUN_VERSION: '1.4.2' }
					},
					pinned: { image: 'registry.cloudflare.com/acct/builder@sha256:abc' }
				}
			},
			{ className: 'Api', image: './api/Dockerfile' }
		],
		...overrides
	} satisfies DevflareConfig)
}

/** A runner that answers from a table and records every command it was asked to run. */
function createRecordingRunner(
	answer: (command: string, args: string[]) => Partial<ContainerCommandResult> = () => ({})
): { runner: ContainerCommandRunner; calls: string[] } {
	const calls: string[] = []
	return {
		calls,
		runner: {
			async exec(command, args) {
				calls.push([command, ...args].join(' '))
				return { exitCode: 0, stdout: '', stderr: '', ...answer(command, args) }
			}
		}
	}
}

describe('planLocalDurableObjectContainers', () => {
	test('plans only durable_object containers, with absolute paths and a tag per image', () => {
		const plan = planLocalDurableObjectContainers(makeConfig(), configDir)

		expect(plan).toEqual([
			{
				className: 'Builder',
				images: [
					{
						name: 'base',
						tag: localContainerImageTag(configDir, 'Builder', 'base'),
						source: {
							kind: 'dockerfile',
							dockerfile: resolve(configDir, 'container/Dockerfile'),
							buildContext: resolve(configDir, 'container'),
							buildVars: { BUN_VERSION: '1.4.2' }
						}
					},
					{
						name: 'pinned',
						tag: localContainerImageTag(configDir, 'Builder', 'pinned'),
						source: {
							kind: 'registry',
							image: 'registry.cloudflare.com/acct/builder@sha256:abc'
						}
					}
				]
			}
		])
	})

	test('uses an explicit build context over the Dockerfile directory', () => {
		const plan = planLocalDurableObjectContainers(
			makeConfig({
				containers: [
					{
						className: 'Builder',
						schedulingPolicy: 'durable_object',
						images: { base: { dockerfile: './container/Dockerfile', buildContext: '.' } }
					}
				]
			}),
			configDir
		)

		expect(plan[0].images[0].source).toMatchObject({ buildContext: configDir })
	})

	test('refuses two durable_object entries for one class', () => {
		const config = makeConfig({
			containers: [
				{ className: 'Builder', schedulingPolicy: 'durable_object' },
				{ className: 'Builder', schedulingPolicy: 'durable_object' }
			]
		})

		expect(() => planLocalDurableObjectContainers(config, configDir)).toThrow(
			'more than one durable_object container entry'
		)
	})
})

describe('localContainerImageTag', () => {
	test('is a lowercase Docker tag that differs by project, class and image', () => {
		const tag = localContainerImageTag(configDir, 'My_Builder', 'Base Image')

		expect(tag).toMatch(/^devflare-dev\/my-builder-base-image:[a-f0-9]{12}$/)
		expect(localContainerImageTag(resolve('/other'), 'My_Builder', 'Base Image')).not.toBe(tag)
		expect(localContainerImageTag(configDir, 'Other', 'Base Image')).not.toBe(tag)
		expect(localContainerImageTag(configDir, 'My_Builder', 'other')).not.toBe(tag)
		expect(localContainerImageTag(configDir, 'My_Builder', 'Base Image')).toBe(tag)
	})
})

describe('toMiniflareContainerOption', () => {
	test('maps each image name to its local tag, and an image-less container to {}', () => {
		expect(
			toMiniflareContainerOption({
				className: 'Builder',
				images: [
					{
						name: 'base',
						tag: 'devflare-dev/builder-base:1',
						source: { kind: 'registry', image: 'x' }
					}
				]
			})
		).toEqual({ images: [{ name: 'base', image: 'devflare-dev/builder-base:1' }] })
		expect(toMiniflareContainerOption({ className: 'Sandbox', images: [] })).toEqual({})
	})
})

describe('attachDurableObjectContainers', () => {
	const containers = new Map([['Builder', { images: [{ name: 'base', image: 'tag:1' }] }]])

	test('turns the container-backed namespace into a SQLite one carrying the container', () => {
		const attached = attachDurableObjectContainers(
			{ BUILDER: 'Builder', COUNTER: 'Counter' },
			new Map([
				['BUILDER', 'Builder'],
				['COUNTER', 'Counter']
			]),
			containers
		)

		expect(attached).toEqual({
			BUILDER: {
				className: 'Builder',
				useSQLite: true,
				container: { images: [{ name: 'base', image: 'tag:1' }] }
			},
			COUNTER: 'Counter'
		})
	})

	test('matches the configured class when the namespace runs a generated wrapper', () => {
		const attached = attachDurableObjectContainers(
			{ BUILDER: '__DevflareBUILDERRpcWrapper' },
			new Map([['BUILDER', 'Builder']]),
			containers
		)

		expect(attached.BUILDER).toMatchObject({
			className: '__DevflareBUILDERRpcWrapper',
			container: { images: [{ name: 'base', image: 'tag:1' }] }
		})
	})

	test('refuses a container whose class no namespace serves', () => {
		expect(() =>
			attachDurableObjectContainers(
				{ COUNTER: 'Counter' },
				new Map([['COUNTER', 'Counter']]),
				containers
			)
		).toThrow('no Durable Object binding in this worker serves that class')
	})
})

describe('getDurableObjectBindingClassNames', () => {
	test('reads string and object bindings', () => {
		const names = getDurableObjectBindingClassNames(
			makeConfig({
				bindings: {
					durableObjects: { A: 'Alpha', B: { className: 'Beta', scriptName: 'beta.ts' } }
				}
			})
		)

		expect([...names]).toEqual([
			['A', 'Alpha'],
			['B', 'Beta']
		])
	})
})

describe('areLocalContainersDisabled', () => {
	test.each([
		['0', true],
		['false', true],
		['NO', true],
		['1', false],
		[undefined, false]
	])('DEVFLARE_ENABLE_CONTAINERS=%p → %p', (value, expected) => {
		expect(areLocalContainersDisabled({ DEVFLARE_ENABLE_CONTAINERS: value })).toBe(expected)
	})
})

describe('prepareLocalDurableObjectContainers', () => {
	test('returns null and runs nothing when the config has no durable_object container', async () => {
		const { runner, calls } = createRecordingRunner()
		const prepared = await prepareLocalDurableObjectContainers({
			config: makeConfig({ containers: [{ className: 'Api', image: './Dockerfile' }] }),
			configDir,
			env: {},
			runner,
			platform: 'linux'
		})

		expect(prepared).toBeNull()
		expect(calls).toEqual([])
	})

	test('returns null and runs nothing when DEVFLARE_ENABLE_CONTAINERS=0', async () => {
		const { runner, calls } = createRecordingRunner()
		const prepared = await prepareLocalDurableObjectContainers({
			config: makeConfig(),
			configDir,
			env: { DEVFLARE_ENABLE_CONTAINERS: '0' },
			runner,
			platform: 'win32'
		})

		expect(prepared).toBeNull()
		expect(calls).toEqual([])
	})

	test('refuses Windows before touching the engine', async () => {
		const { runner, calls } = createRecordingRunner()

		await expect(
			prepareLocalDurableObjectContainers({
				config: makeConfig(),
				configDir,
				env: {},
				runner,
				platform: 'win32'
			})
		).rejects.toThrow('cannot run on Windows')
		expect(calls).toEqual([])
	})

	test('refuses when no engine answers, naming the opt-out', async () => {
		const { runner } = createRecordingRunner(() => ({ exitCode: 1, stderr: 'daemon down' }))

		await expect(
			prepareLocalDurableObjectContainers({
				config: makeConfig(),
				configDir,
				env: {},
				runner,
				platform: 'linux'
			})
		).rejects.toThrow('DEVFLARE_ENABLE_CONTAINERS=0')
	})

	test('builds Dockerfile images, pulls a missing registry image, pulls the egress image, and returns the options', async () => {
		const pinned = 'registry.cloudflare.com/acct/builder@sha256:abc'
		const { runner, calls } = createRecordingRunner((_command, args) => {
			if (args[0] === 'image' && args[1] === 'inspect') return { exitCode: 1 }
			if (args[0] === 'context') return { stdout: 'unix:///run/docker.sock\n' }
			return {}
		})

		const prepared = await prepareLocalDurableObjectContainers({
			config: makeConfig(),
			configDir,
			env: {},
			engine: 'docker',
			runner,
			platform: 'linux'
		})

		const baseTag = localContainerImageTag(configDir, 'Builder', 'base')
		const pinnedTag = localContainerImageTag(configDir, 'Builder', 'pinned')
		expect(calls).toEqual([
			'docker info',
			[
				'docker build --load --provenance=false --platform linux/amd64',
				`-t ${baseTag}`,
				`-f ${resolve(configDir, 'container/Dockerfile')}`,
				'--build-arg BUN_VERSION=1.4.2',
				resolve(configDir, 'container')
			].join(' '),
			`docker image inspect ${pinned}`,
			`docker pull --platform linux/amd64 ${pinned}`,
			`docker tag ${pinned} ${pinnedTag}`,
			`docker image inspect ${DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE}`,
			`docker pull ${DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE}`,
			'docker context inspect --format {{.Endpoints.docker.Host}}'
		])
		expect(prepared?.engine).toBe('docker')
		expect(prepared?.containerEngine).toEqual({
			localDocker: { socketPath: 'unix:///run/docker.sock' }
		})
		expect([...(prepared?.containersByClassName ?? [])]).toEqual([
			[
				'Builder',
				{
					images: [
						{ name: 'base', image: baseTag },
						{ name: 'pinned', image: pinnedTag }
					]
				}
			]
		])
	})

	test('reuses images already present and honours the egress image override', async () => {
		const { runner, calls } = createRecordingRunner()

		await prepareLocalDurableObjectContainers({
			config: makeConfig({
				containers: [
					{
						className: 'Builder',
						schedulingPolicy: 'durable_object',
						images: { pinned: { image: 'registry.cloudflare.com/acct/b@sha256:abc' } }
					}
				]
			}),
			configDir,
			env: { MINIFLARE_CONTAINER_EGRESS_IMAGE: 'local/egress:1', DOCKER_HOST: '/tmp/d.sock' },
			engine: 'docker',
			runner,
			platform: 'linux'
		})

		expect(calls.filter((call) => call.includes(' pull '))).toEqual([])
		expect(calls).toContain('docker image inspect local/egress:1')
	})

	test('names the image when a build fails', async () => {
		const { runner } = createRecordingRunner((_command, args) =>
			args[0] === 'build' ? { exitCode: 1, stderr: 'no such file' } : {}
		)

		await expect(
			prepareLocalDurableObjectContainers({
				config: makeConfig(),
				configDir,
				env: {},
				engine: 'docker',
				runner,
				platform: 'linux'
			})
		).rejects.toThrow('Could not build container image "base"')
	})
})

describe('resolveEngineSocket', () => {
	test('prefers WRANGLER_DOCKER_HOST, then DOCKER_HOST, adding the unix scheme to a bare path', async () => {
		const { runner, calls } = createRecordingRunner()

		expect(
			await resolveEngineSocket('docker', runner, {
				WRANGLER_DOCKER_HOST: '/a.sock',
				DOCKER_HOST: 'unix:///b.sock'
			})
		).toBe('unix:///a.sock')
		expect(await resolveEngineSocket('docker', runner, { DOCKER_HOST: 'unix:///b.sock' })).toBe(
			'unix:///b.sock'
		)
		expect(calls).toEqual([])
	})

	test("asks Podman for its host-side socket, per platform, and falls back to Docker's default", async () => {
		const podman = createRecordingRunner(() => ({ stdout: '/run/user/1000/podman/podman.sock' }))
		expect(await resolveEngineSocket('podman', podman.runner, {}, 'linux')).toBe(
			'unix:///run/user/1000/podman/podman.sock'
		)
		expect(podman.calls).toEqual(['podman info --format {{.Host.RemoteSocket.Path}}'])

		const machine = createRecordingRunner(() => ({ stdout: '/Users/me/podman.sock\n' }))
		expect(await resolveEngineSocket('podman', machine.runner, {}, 'darwin')).toBe(
			'unix:///Users/me/podman.sock'
		)
		expect(machine.calls).toEqual([
			'podman machine inspect --format {{.ConnectionInfo.PodmanSocket.Path}}'
		])

		const silent = createRecordingRunner(() => ({ exitCode: 1 }))
		expect(await resolveEngineSocket('docker', silent.runner, {})).toBe(
			'unix:///var/run/docker.sock'
		)
	})
})

describe('DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE', () => {
	test("matches the installed Miniflare's own default", () => {
		const require = createRequire(import.meta.url)
		const miniflareEntry = require.resolve('miniflare')
		const source = readFileSync(miniflareEntry, 'utf8')
		const match = /DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE = "([^"]+)"/.exec(source)

		expect(match?.[1]).toBe(DEFAULT_CONTAINER_EGRESS_INTERCEPTOR_IMAGE)
	})
})
