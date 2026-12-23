---
'devflare': minor
---

Containers can use Cloudflare's `durable_object` scheduling policy, where the Durable Object picks
the image and instance size each time it calls `ctx.container.start()`. Cloudflare's
scheduling-policy docs mark the `default` policy deprecated, and its 2026-09-30 announcement says
the `Container` class from `@cloudflare/containers` gets no updates after 2026-12-31, so this is the
shape new containers should take.

```ts
containers: [
	{
		className: 'Builder',
		schedulingPolicy: 'durable_object',
		images: { base: { dockerfile: './container/Dockerfile' } }
	}
]
```

**It compiles to exactly what Wrangler takes for that policy:** `class_name`, `scheduling_policy`,
`name` and `images` (each a `{ dockerfile, build_context?, build_vars? }` or a digest-pinned
`{ image }`). The schema refuses `image`, `instanceType`, `maxInstances` and the rollout fields on
such an entry, as Wrangler does. Existing entries parse and compile unchanged; `schedulingPolicy:
'default'` may now be spelled out.

**`devflare dev` and `createTestContext()` run it locally, as `wrangler dev` does.** Devflare builds
each Dockerfile image (or reuses or pulls a registry image) with Docker or Podman for `linux/amd64`,
pulls Miniflare's egress interceptor image, and attaches the container to its Durable Object in
Miniflare with SQLite storage. `ctx.container.images`, `start({ enableInternet: false })` and the
`interceptOutboundHttp()`, `interceptOutboundHttps()` and `interceptAllOutboundHttp()` rules then
run against a real local container. In `createTestContext()`, the `WorkerEntrypoint` classes a
container-backed Durable Object's module exports are exported from the test gateway too, so an
intercept can target `ctx.exports.<Name>`.

Local containers need Linux or macOS: workerd cannot reach a Windows named pipe, so on Windows
devflare refuses and points at WSL, as Wrangler does. `DEVFLARE_ENABLE_CONTAINERS=0` starts without
them, leaving `ctx.container` undefined. `devflare workspace dev` does not run them yet and refuses
an app that declares one, and `containers.start()` refuses a `durable_object` entry, which only its
Durable Object can start.

**A worker that is only referenced runs its containers too.** When the config reaches a worker
through a `ref()` service binding (in `createTestContext()` and in `devflare dev`), or binds a Durable
Object class of another worker (in `createTestContext()`), that worker's `durable_object` containers
are built from its own config and attached where devflare hosts its Durable Objects, with the
intercept targets its modules export. So a test
can drive a container through the service binding that production uses. A config that references
such a worker now needs an engine in those runs (or `DEVFLARE_ENABLE_CONTAINERS=0`), even when it
declares no container itself. `devflare workspace dev` refuses an app that reaches one through a service
binding, and the Vite plugin leaves a referenced worker's containers out, so `ctx.container` is
undefined there.

**For TypeScript consumers:** a `containers` entry's type is now a union of the two policies'
shapes, so code that reads `config.containers[i].image` must first check `schedulingPolicy`.
