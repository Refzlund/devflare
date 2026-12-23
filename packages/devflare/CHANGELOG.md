# devflare

## 1.0.0-next.116

### Minor Changes

- 49d83b8: An option a command doesn't know is refused before anything runs, and the exit code is 1. Until now it
  was skipped without a word, so `devflare deploy --prod --dryrun` deployed. The message names the option
  that was probably meant. It also covers `--env=production`: a value follows its option after a space.
  
  This can stop a script that passes an option devflare never read, such as `devflare dev --env preview`.
  Taking the option out changes nothing about what the command did.

### Patch Changes

- 49d83b8: On Windows with Node 25, a command that had worked could end with "Assertion failed:
  !(handle->flags & UV_HANDLE_CLOSING)" and exit code 127, because Node aborts when a program tells it to
  exit right after a request. devflare now lets Node end by itself and keeps the command's own exit code. A
  command that leaves something open is still ended, after a second.
  
  Wrangler can end that way too. `devflare deploy` called such a deploy failed although it was live. It now
  believes what Wrangler wrote down: a recorded upload without a recorded failure counts, with a warning.
  A failed deploy also says why Wrangler failed, or which code it ended with.
- 49d83b8: `devflare deploy --prod --build <path>` no longer reports drift only because the build was made without
  `--env`: that is the production target by another name. And the drift message no longer says that
  `--force` is needed. It never was; the deploy goes on with the build it was given.

## 1.0.0-next.115

### Minor Changes

- 4f4d9d3: `devflare deploy --secrets-file <path>` puts a Worker's code and its secrets online as one version.
  The file is JSON or `.env` format, and the option is Wrangler's own: Devflare checks that the file is
  there before it builds or creates anything, then passes the path to `wrangler deploy` or
  `wrangler versions upload`. It never opens the file and never prints a value. The option works with
  `--prod`, `--preview`, `--preview <name>` and `--percentage`.
  
  The upload adds and replaces secrets and never removes one. A secret the file leaves out, or sets to
  `null` in JSON, keeps the value the Worker already had, so deleting a line from the file does not
  remove the secret; `wrangler secret delete <NAME> --name <worker>` does. In a `.env` file, a value that contains `#` has to be quoted, because
  Wrangler reads the rest as a comment.

## 1.0.0-next.114

### Patch Changes

- 0714e72: `devflare build` and `devflare dev` now judge a two-argument `fetch` handler the same whether they
  run under Node or Bun. A handler that takes two arguments has to declare its style
  (`defineFetchHandler(fn, { style: 'worker' })` or `{ style: 'resolve' }`), and one that does not is
  refused at build time, because the worker would fail every request. Under Node, which is what an
  installed `devflare` runs on, that check mostly never ran: Node could not import the handler's
  module (a bare Windows path, an import without its extension, `cloudflare:workers`), the failed
  import was ignored, and the build ended in "Build complete!". Under Bun the same happened to a
  module that imports `cloudflare:workers`.
  
  The module is now bundled the way the worker itself is, with stand-ins for `cloudflare:*`, and
  checked in a thread of its own. `devflare dev` checks it when it starts, not on every reload. A
  build that used to pass can now be refused, but only for a worker whose every request already failed
  with this same error.
  
  A module that still cannot be loaded, for example because it uses a binding while it is being
  evaluated, does not fail the build. Devflare warns instead, naming the file, the reason and what to
  declare.
- 04e9d9f: A Durable Object class listed in a migration's `new_sqlite_classes` now runs `ctx.storage.sql`,
  and so one-transaction SQL writes through `ctx.storage.transactionSync`, under
  `createTestContext()` and `devflare dev`, as it does once deployed. Until now Devflare asked
  Miniflare for SQLite-backed storage only for a class with a `durable_object` container, so every
  other SQLite class had its SQL hidden locally (`SQL is not enabled for this Durable Object class`)
  while the deploy, which already copies `new_sqlite_classes` into the Wrangler config, had it on.
  
  The migrations decide, replayed in order the way Miniflare replays them: within one migration,
  deleted classes, then renamed ones, then `new_classes`, then `new_sqlite_classes`. So a SQLite
  class renamed by a later migration keeps SQL under its new name, and a `new_classes` class keeps
  SQL hidden, as it does on Cloudflare. A class behind the test harness's generated RPC wrapper is
  matched by its configured name. In `createTestContext()`, a referenced worker's Durable Objects
  follow that worker's own migrations, whether reached through a `ref()` service binding or a
  cross-worker Durable Object binding; so does a service-bound worker's under `devflare dev`
  without Vite.
  
  An inconsistent migration list still loads, as before; Cloudflare refuses it at deploy. Locally,
  renaming or deleting a class no earlier migration introduced changes nothing, and introducing a
  class that already exists keeps the backend it was first introduced with, as a deployed class does.
  
  Not covered yet: a referenced worker's Durable Objects under the Vite plugin (`vite dev`) keep SQL
  hidden, and migrations kept only in `wrangler.passthrough` are not read locally.

## 1.0.0-next.113

### Minor Changes

- 447da90: `devflare tokens --new` can now make a token with exactly the permissions its job needs,
  instead of Devflare's fixed wide set, and the bootstrap token no longer has to be a
  command-line argument.
  
  ```bash
  devflare tokens --new reader --flags ACCOUNT_SETTINGS_READ,D1_READ,WORKERS_R2_STORAGE_READ \
  	--expires 90d --allow-ip 203.0.113.7
  devflare tokens --new routes --flags WORKERS_ROUTES_WRITE --zones example.com,example.app
  devflare tokens --show reader --format json
  ```
  
  - `--flags <flag,…>` grants only the permission groups named. A flag is the group's Cloudflare
    name in capitals with underscores (`D1 Read` → `D1_READ`), read live from Cloudflare's
    permission-groups API; `devflare tokens --list-flags` lists every flag the account offers. A
    flag ending in `_EDIT` also matches the API's `_WRITE` group, since the dashboard and the API
    name the same group differently (a group literally named `… Edit` still wins). A list written
    with spaces after its commas (`--flags D1_READ, D1_EDIT`) is read as one list; this applies
    to `devflare tokens` only.
  - `--zones <zone,…>` (names or ids, or `'*'`) places zone-scoped flags, and `--workers
    <worker,…>` (names or script tags) places single-Worker flags such as Cloudflare's per-Worker
    Editor role. A zone- or Worker-scoped flag with nothing named is refused, rather than reaching
    every zone. A flag Cloudflare publishes for both the account and zones goes on the named zones
    when `--zones` is given, and on the account otherwise.
  - `--expires <when>` (`30d`, `2027-01-31`, or a timestamp), `--allow-ip` and `--deny-ip` add an
    expiry and a client-IP filter, with or without `--flags`. Ranges are sent in canonical form, and
    one with bits set below its prefix is refused. `--dry-run` prints the create request instead of
    sending it.
  - A token made with `--flags`, `--expires`, `--allow-ip` or `--deny-ip` is read back from
    Cloudflare; when the stored token differs from the request, devflare deletes it again and
    shows no secret.
  - `devflare tokens --show [name]` prints what a token may actually do: each permission on each
    resource, the expiry and the IP filter, for the token named or every token on the account,
    with `--format json` for scripts.
  - Leave the bootstrap token out and devflare asks for it without echo, or pipe it in with
    `--token-stdin`. Passing it as the first argument still works, with a warning, because it sits
    in the process list while devflare runs.
  - Not yet checked against a live token create: the IP filter is sent as `condition.request_ip`
    (Cloudflare's API schema and SDK; its how-to page writes `request.ip`), and a single Worker is
    named by the resource key `com.cloudflare.edge.worker.script.<script tag>`, which Cloudflare's
    API reference does not document. The read-back deletes the token if either did not stick.
  - A plain `devflare tokens --new <name>` sends the same request as before. Newly refused, where
    they used to be ignored: extra positional arguments (`devflare tokens T --new my preview`),
    `--format` outside `--show`/`--list-flags`, and a value given to a flag that takes none. No
    error message quotes a value shaped like a token, and a token-shaped name is refused.
  - Fixed: a failure inside a token operation is now reported as an error line instead of escaping
    as a fatal error with a stack trace, and a misplaced option now says what is wrong instead of
    printing only the usage.

### Patch Changes

- 447da90: Creating an API token is no longer retried after a failure that may come after Cloudflare acted.
  The API client retried every request on a network error, its timeout, or a 408/425/429/5xx
  answer; for `POST /accounts/:id/tokens` a retry after Cloudflare had already made the token made a
  second one whose secret nobody ever saw, and since token names may repeat, `devflare tokens --roll`
  and `--delete` then acted on both.
  
  `APIClientOptions` gains `retry: 'transient' | 'rate-limit-only'`. `transient` is the default and
  keeps the old behaviour for every other request; `createAccountOwnedAPIToken` uses
  `rate-limit-only`, which retries a 429 alone. When a create fails in a way that does not say whether
  the token exists, `devflare tokens --new` says so and names the `--show` command that checks.

## 1.0.0-next.112

### Patch Changes

- 4d09453: Email Routing rules and catch-alls whose action is `worker` are now set after Wrangler's upload instead of before it, so the first deploy of a Worker that routes mail to itself is no longer refused before the Worker exists. If Cloudflare still answers `2016: Workers Script Info not found` right after the upload, the route is retried three times a few seconds apart before the deploy fails; any failure says the Worker was uploaded and which route was not set, and a deploy that stops before that step names the routes it left unset. `--dry-run` lists these routes as "after the upload".

## 1.0.0-next.111

### Minor Changes

- db7974c: Containers can use Cloudflare's `durable_object` scheduling policy, where the Durable Object picks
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

## 1.0.0-next.110

### Minor Changes

- 9cca5e1: `resolveConfigEnvVarsFromSources` is exported from `devflare`: the `env.X` descriptor resolution
  `devflare build` and `devflare deploy` run, from values the caller passes, reporting a missing
  required variable instead of throwing.
  
  `resolveConfigEnvVarsFromSources(config, { environment, sources, mode })` merges the environment's
  `env.<name>` section over the base and then resolves every descriptor in the merged `vars`, in that
  order, as a build does. `mode` defaults to `build`, where `.dev()` and `.absentInDev()` do not
  apply. A descriptor reads `sources` and nothing else: no `.env` file, and `process.env` only if
  that is what is passed (as a plain object, such as `{ ...process.env }`). Preview-scoped names are
  materialised as a build materialises them, from `DEVFLARE_PREVIEW_*` in `process.env`. It returns
  `{ config, missing }`. A required variable with no value is listed in `missing`, with its path
  under `vars`, and left out of `config.vars`; a parser that refuses a value still throws, with
  `code: 'ENV_VAR_PARSE_FAILED'`. The returned `config` has no `env` sections, so compiling it
  again for the environment cannot merge an unresolved descriptor back in. Compile the result with
  `compileBuildConfig(config, undefined, { alreadyResolved: true })`, as `deploy --dry-run` does.
  
  A predeploy check needed this to see what a `.default()` ships. `loadConfig({ dotenv: false })` and
  `compileBuildConfig` left each descriptor as an object, so a check reading `vars` as strings passed
  `env.SHARE_ORIGIN.default('http://localhost:5991')` while a deploy shipped the localhost address.
  The internal resolvers were no substitute: they read the dotenv files, and in build mode they throw
  on a required variable with no value, which fails a correct config that nobody has provisioned in
  the check's environment. Those resolvers stay internal and now share this one's core, so all of
  them resolve in the same order.

## 1.0.0-next.109

### Patch Changes

- de513f7: `devflare deploy` now resolves `env.X` descriptors after it merges the target environment. `devflare build` and `deploy --dry-run` already worked this way.
  
  Before this, a deploy resolved only the base `vars` and merged `env.<name>` afterwards. A descriptor in `env.production.vars` (or in `env.preview.vars` for `--preview`) therefore reached the Worker unresolved: the var held the object `{"__devflareEnvDescriptor":true,…}` instead of its string, while the dry run printed the right value. A deploy also demanded a required base descriptor that the environment replaces. Build, dry run and deploy now resolve through one call, so a deploy ships the values its dry run prints.
  
  The same ordering caused two other symptoms, and both are fixed:
  
  - Every deploy of a config with an `env` section for its target warned "source config changed since build" about the artefact it had just built.
  - The dry run's "Resolved view" showed `env.<name>.vars` descriptors unresolved.

## 1.0.0-next.108

### Patch Changes

- b474e92: A config written `defineConfig(async () => …)` is now typed and referenced as what it is: a
  Promise.
  
  **`defineConfig` picks the right overload for a factory.** Any function satisfied the config
  object's type on its own, because a function's `name` is a string and every other field is
  optional. So the object overload took every factory: an async factory typed as `TypedConfig` and
  reading `config.bindings` type-checked while it was `undefined` at runtime. It now types as
  `Promise<TypedConfig<…>>`, explicit `defineConfig<Entrypoints>(async () => …)` included.
  
  The same mistake meant that no factory's body was checked against the config schema. A factory
  returning `bindings: { kv: 42 }` compiled without an error, and its returned object got no editor
  completions. Both kinds of factory are now checked against the schema and get the config's
  completions, and a sync factory's `vars` are inferred as an object's are. **A factory config may
  report type errors it had all along**, including a factory that declares a parameter, which
  `defineConfig` never passes. A plain object config types as before, and its errors now point at the
  field that is wrong rather than at the whole call. A value typed as `DefineConfigInput`, which may
  be either form, now types as `TypedConfig<…> | Promise<TypedConfig<…>>`.
  
  **`ref()` evaluates the referenced module's default before reading `name`.** It awaits it and calls
  it when it is a factory, as c12 does when `loadConfig` reads a config file. Before this change, a
  ref to an async config threw `Referenced config must have a "name" property`, and a ref to a module
  exporting a named factory (`export default function makeConfig() {…}`) resolved to a worker called
  `makeConfig`. `ref().config` is now typed as the config such a module evaluates to, not as the
  function it exports.
  
  **`ref().worker(…)` keeps the entrypoints a config declares.** For any config written
  `defineConfig<Entrypoints>(…)`, object or factory, the accessor widened to `string`, so an
  unknown entrypoint name type-checked. It is now limited to `Entrypoints`.

## 1.0.0-next.107

### Minor Changes

- 23695fd: `DEVFLARE_LOCAL_DEV_VARS=off` turns the local-vars overlay off. In dev, Devflare lays the app
  directory's `.dev.vars` (`.dev.vars.<env>` when `CLOUDFLARE_ENV` names one), or without it
  wrangler's `.env` fallback, over a config's `vars`. That beats whatever the config computed from the
  environment, so a launcher that decides those values itself had no way to hold them. A test harness
  pointing a server at its own instance is the motivating case: a stray `.dev.vars` in the app
  directory could point it somewhere else.
  
  With the switch off, `applyLocalDevVarsToConfig` returns the config unchanged and reads none of those
  files, so `vars` are exactly what the config and its `env.NAME` descriptors resolved to. It covers
  every path that resolves through `resolveDevConfig`: the dev server, a workspace app, Miniflare
  started from a config, the test contexts and the SvelteKit `platform.env`. It does not reach
  wrangler's own read, so an app that hands `getPluginContext().cloudflareConfig` to
  `@cloudflare/vite-plugin` still gets `.dev.vars` in that plugin's worker.
  
  It is read from `process.env` at resolution time, so a Vite child inherits it from `devflare dev`. In
  `workspace dev` it is set on the coordinator, since a manifest's per-app `env` cannot carry a
  `DEVFLARE_` key. `0`, `false`, `no` and `off` turn it off; `1`, `true`, `yes`, `on`, empty or unset
  keep the overlay. Any other value is refused with an error naming it, because a launcher sets this
  to keep the overlay off and a misspelling would otherwise leave it on. The ancestor `.env` walk that
  feeds `env.NAME` descriptors is not affected.
  
  The variable's name is exported from the root entry, and from the worker-safe browser entry, as
  `LOCAL_DEV_VARS_ENV`, so a launcher and a test asserting it can name the same variable.

## 1.0.0-next.106

### Minor Changes

- 8cb525b: `loadConfig` takes `dotenv: false`, and `compileBuildConfig` is exported from `devflare`.
  
  `loadConfig({ cwd, dotenv: false })` skips the dotenv layer and nothing else. No `.env.public`,
  `.env.dev` or `.env` is copied into `process.env`. c12's file resolution and `extends` layers, the
  schema, `ref()` resolution and the framework providers all run as before. (Bun's own `.env` loading
  happens before any script runs, so a process that must not see those files is started with
  `bun --no-env-file`.) `compileBuildConfig(config, 'production')` is the offline compile `devflare
  build` uses: the environment's overrides merged in and `wrangler.passthrough` applied last. A binding
  configured by name stays a name, where `compileConfig` refuses it until `loadResolvedConfig` has
  looked its id up.
  
  A predeploy check grading a config under a controlled environment needed both. Before this, it
  could either run the dotenv layer, letting an untracked file decide the answer, or import the
  config module itself and read only its top-level `vars`. The second misses `env.production`,
  `extends`, `wrangler.passthrough.vars` and a sibling `devflare.config.js`, which c12 loads ahead of
  the `.ts`. The compiled `vars` are still not everything a deploy ships: an `env.X` descriptor stays a
  descriptor until a deploy resolves it, and preview-scoped names read `DEVFLARE_PREVIEW_*`, which
  `deploy --prod` clears. The docs say so. `loadConfig` still runs the layer by default.

## 1.0.0-next.105

### Patch Changes

- c5781ef: On Windows the Browser Rendering shim no longer reports a Chrome that has exited as still running:
  
  ```
  [BrowserShim] Failed to close Chrome for session …: Chrome (pid 11076) was still running after its
  DevTools connection closed and it was killed: ERROR: The process with PID 11076 (child process of
  PID 15200) could not be terminated.
  Reason: There is no running instance of the task.
  ```
  
  After a client closes its browser, the shim waits for Chrome to exit before deciding it must be
  killed. It decided by the runtime's `exit` event alone, and on Windows that event can arrive
  seconds after Chrome has exited. Measured under Bun and Node alike, it came more than a second
  after the operating system reported the exit in about one session in six, 17.6 s at worst. Past
  the 5 s grace the shim killed a Chrome that was already gone, waited 5 s more for the event, and
  logged it as an error — while taskkill answered "There is no running instance of the task" for its
  pid.
  
  The shim now also asks the operating system (`process.kill(pid, 0)`) while it waits, so a Chrome
  that has exited is seen out within a tenth of a second, silently, whether or not the event has
  come; a debug line records when it was the operating system's answer that decided. A Chrome the OS
  still reports running after the kill is still reported. If the operating system cannot be asked at
  all, the error names the Chrome and says whether it was killed.
- 3ffd6c0: A worker's `console.warn` now shows in the `devflare dev` log as a warning instead of an error. The
  dev servers routed workerd's `warn` and `error` lines alike to the logger's `error`, so every
  warning printed with an ` ERROR ` badge. `warn` lines now go to the logger's `warn` (or
  `console.warn` when the logger has none); `error` lines are unchanged.

## 1.0.0-next.104

### Minor Changes

- c0cc5ce: Export the dotenv layer's pure readers from `devflare`: `getDevflareDotenvPaths`,
  `parseDevflareEnvFile` and `loadDevflareDotenv` (with its `LoadDevflareDotenvResult` type).
  
  Every command that loads a config runs this layer first, `deploy --prod` included, so a script
  that must know what a deploy will see — a predeploy guard refusing a committed dev value — had to
  mirror the parser and the file walk, and a mirror drifts silently. The internal barrel's types
  already declared two of these, but no entrypoint backed them. They are now public, and they are
  the same functions `loadConfig` calls rather than copies. The mutating
  `loadDevflareDotenvIntoProcess` stays internal.
  
  The docs now also say plainly that `.env.dev` reaches production deploys: the files a command loads
  do not depend on its mode.
  
  One fix in the walk itself: on Windows it climbed past a drive root to `/`, which resolves against
  the drive the PROCESS is on. A project on `D:` run from `C:` read `C:\.env*`, and a project on the
  process's own drive listed that drive root's files twice. The walk now ends at the drive root. The
  browser stubs for the three readers say to call them from Node, since `devflare/test` and
  `devflare/runtime` do not carry them.

## 1.0.0-next.103

### Patch Changes

- 24ab152: The local BROWSER binding now closes the other end of its DevTools relay whatever code the first
  end closed with. A `browser.close()` — or any CDP command — that is in flight when Chrome exits or
  crashes now fails at once instead of waiting out puppeteer's 180-second `protocolTimeout`. (A Chrome
  that stays up and simply never answers still waits it out; nothing closed, so there is nothing to
  relay.) The dev log also no longer prints
  
  ```
  ERROR  [BrowserBinding] Failed to close socket: Invalid WebSocket close code: 1005.
  ERROR  [BrowserBinding] Failed to close socket: Invalid WebSocket close code: 1006.
  ```
  
  once per session.
  
  The relay between `@cloudflare/puppeteer` and Chrome copied one end's close code onto the other. The
  two codes every session produces are reserved — workerd reports 1006 when Chrome exits and drops its
  socket, and 1005 for `@cloudflare/puppeteer`'s own disconnect, a bare `ws.close()` — and workerd
  refuses to SEND either. The copy threw, the relay logged it, and the other end was never closed.
  When Chrome went down with a CDP command still in flight, the client was never told, and the
  command waited out puppeteer's 180-second `protocolTimeout`. A crash does that every time; it was
  also seen on `browser.close()` itself, whose reply Chrome can exit without sending.
  
  The relay now sends the nearest close each end may carry, measured against workerd itself: a close
  with no status is relayed as no status, a code RFC 6455 assigns for sending passes through, and anything
  else — 1006 above all — becomes 1011 with the original code in the reason. If workerd refuses a coded
  close anyway, the socket is closed without a code rather than left open; only a socket that cannot
  be closed at all is still reported. The shim's own websocket relay had the same check and the same
  defect, and uses the same translation.
  
  Measured with real Chrome and `@cloudflare/puppeteer` 1.4.0, 20 sessions each: a command in flight
  when Chrome crashed was still pending after 10 s in 20 of 20 sessions before, and was rejected in
  44–184 ms in 20 of 20 after; ordinary sessions printed 20 `Failed to close socket` lines before and
  0 after.
- 9454639: On Windows the Browser Rendering shim no longer prints `taskkill` errors into the dev log every time
  a session ends:
  
  ```
  ERROR: The process "17540" not found.
  ERROR: The process with PID 17308 (child process of PID 20932) could not be terminated.
  Reason: The operation attempted is not supported.
  ```
  
  When a client closes its browser, Chrome exits and the shim learns of it from puppeteer's
  `disconnected` event. The shim answered with `browser.close()`. puppeteer-core then tried a CDP close
  over the connection that had just dropped, failed, and fell back to `@puppeteer/browsers`' process
  kill — `execSync('taskkill /pid … /T /F')` with no `stdio`, which hands taskkill's stderr straight to
  the terminal while Chrome's process tree is half gone. That happened on every session close (10 of 10
  measured).
  
  A Chrome that disconnected is now given up to 5 s to exit by itself, which it does in milliseconds,
  and nothing is printed. Only one still running after that is killed — by devflare, with the kill's
  output captured, so "already gone" counts as success — and only one that survives even the kill is
  reported. Endings the shim decides on itself (the idle `keep_alive` reaper, shutdown, a DevTools
  connection that timed out) meet a Chrome that is still running, and still close it over CDP.
  
  The shim's own DevTools relay — used by a client that connects to the shim directly, not by the
  `devflare dev` BROWSER binding — used to end the session itself whenever Chrome's socket closed or
  errored, which took the same taskkill path. It now only releases the session: a Chrome that went
  away is reaped as above, and one still running is closed by the idle reaper once `keep_alive`
  passes. `/v1/history` records such a session as `ChromeDisconnected` (or `BrowserIdle`) rather than
  `ChromeError`.
- 93905f8: The Browser Rendering shim's own DevTools relay now relays. This is the relay a client reaches when
  it connects to the shim's `/v1/devtools/browser/<id>` (or `/v1/connectDevtools`) directly; the
  `devflare dev` BROWSER binding does not use it.
  
  It forwarded every message as the Buffer the `ws` library delivered, and `ws` sends a Buffer as a
  BINARY frame. Chrome's DevTools socket speaks text only and drops the connection on a binary frame,
  so no command sent through this relay ever got a reply: the client saw its socket close and nothing
  else. Messages a client sent before the relay's own connection to Chrome had opened (puppeteer starts
  talking as soon as its own socket opens) were also dropped. Text now goes on as text, and early messages wait for Chrome and
  are delivered in order.
  
  Measured with real Chrome under Bun, three sessions: before, 0 replies to `Browser.getVersion`; after,
  every command answered, and each session ended `ChromeDisconnected` within 43–108 ms of
  `Browser.close`, with nothing printed.

## 1.0.0-next.102

### Patch Changes

- bffdd3d: Report a slow Vite start truthfully. `devflare dev` and the workspace dev server waited 15 s for
  Vite's local URL, then warned that it "could not be confirmed" — which read as a fault — and
  stopped listening, so a Vite that served at 25 s (a cold SvelteKit start) was never reported. The
  workspace then printed `Workspace ready` about ten seconds before that app was serving.
  
  Startup still waits at most 15 s per Vite app, on purpose: the child is registered for teardown
  only once that wait returns, and the workspace server waits at most 30 s for a starting server
  before tearing down, so an unbounded wait would leave a Vite that never serves running after
  Ctrl+C. What changed is what happens after the bound:
  
  - at 15 s an info line says Vite is still starting and that its URL will be reported;
  - the URL is reported when it arrives (`started on http://… (after 25.9s)`);
  - a Vite that exits after the bound is reported as an error, which it never was before;
  - a Vite that has neither served nor exited after 60 s gets a warning that it may be stuck;
  - the workspace says `Workspace started — …; waiting for Vite: "app"` and prints
    `Workspace ready` only once every Vite app serves, or a warning naming any that exited first.
  
  A Vite that exits within the first 15 s still fails startup, as before. Once the 15 s have passed,
  an exit or a stall is not reported while the dev server is stopping. The workspace server also no
  longer spawns the next app's Vite once a stop has been requested.

## 1.0.0-next.101

### Patch Changes

- 5f08579: No behaviour change: the per-app generated root from the previous release is now graded where it was
  not. The workspace server takes its Vite-child launcher through the same internal seam as its
  Miniflare loader and coordinator lock, so a test can check that each Vite app's child is handed, as
  its `DEVFLARE_DIR`, the directory its own generated files were written to. A second case runs the
  built CLI with two apps under an absolute `DEVFLARE_DIR` and checks that each app answers with its own
  code.

## 1.0.0-next.100

### Patch Changes

- e0adb79: An absolute `DEVFLARE_DIR` outside the app now works, in `devflare dev` and `workspace dev`. Three
  things stood in the way.
  
  **The modules root.** Each worker's modules root was the app directory (or its `baseDir`), while the
  bundles devflare runs live in the generated-state directory. A `DEVFLARE_DIR` outside the app put
  the bundle outside that root, and dev refused to start:
  
  ```
  Module …/worker-entrypoints/main.js lies outside the worker's modules root …/apps/api; workerd cannot load it.
  ```
  
  An app whose `baseDir` names a subfolder (`baseDir: './src'`) hit the same refusal at the default
  `.devflare`, because the bundle never lives under `src`. The configured root is still used whenever
  it holds every module. When it does not, the root becomes the deepest directory the worker's modules
  share. A configured root on another drive is no longer read as holding the modules (it used to
  yield an absolute module name), and modules that share no directory at all are refused, naming each.
  
  **One directory for every app.** In `workspace dev`, an override that lands outside the apps (any
  absolute path, or a relative one climbing out such as `../gen`) is the same directory for all of
  them. Every app wrote its bundle to one path, and since Miniflare reads the bundles only after the
  last app is prepared, every app served the last one's code. Each such app now keeps its state in the
  subdirectory named by its path below the manifest — `<DEVFLARE_DIR>/apps/api` for `apps/api` — and a
  Vite app's child process is handed that subdirectory as its `DEVFLARE_DIR`. The workspace's own
  state stays where it was, at `<DEVFLARE_DIR>/workspace-data`. An app outside the manifest directory
  has no such subdirectory, so it is refused, naming both directories. An override that stays inside
  each app, such as `.devflare-e2e`, changes nothing.
  
  **The generated Vite config.** It began `import { defineConfig } from 'vite'`, which Node resolves
  from the config file's own directory. Outside every `node_modules`, Vite refused it with
  `Cannot find package 'vite'`. It now exports the config function directly, which is what
  `defineConfig` returned.

## 1.0.0-next.99

### Minor Changes

- 308e6e0: `devflare workspace dev` now holds a lock on its persist directory, so two coordinators can no
  longer open one store at once. Before this, a second coordinator started on the same persist dir
  opened the same SQLite files as the first, and nothing said so.
  
  The coordinator takes an EXCLUSIVE SQLite lock on `<persist>.coordinator.lock` before anything
  opens the store, and holds it until `stop()` has disposed of Miniflare. Beside the lock it writes a
  holder note, `<persist>.coordinator.lock.json`:
  `{"pid":…,"role":"coordinator","since":…,"store":"<persist>"}`. The lock is an OS lock
  (`LockFileEx` on Windows, `fcntl` elsewhere), taken through `bun:sqlite` under Bun and `node:sqlite`
  under Node 22.13+. On an older Node, devflare warns once and runs without it. Only Bun 1.4.2 and
  Node 22.17.1 and 25.9 were exercised; Node 22.13–22.16 are untested.
  
  The two files are SIBLINGS of the persist dir, so they are written into its parent: with
  `persist: '.'`, the directory above the project. That parent must now be writable for a persisting
  workspace to start.
  
  **When the lock is held**, a starting coordinator:
  
  - refuses at once when a live `coordinator` holds it;
  - waits for a live holder whose note carries a `deadline` until `min(deadline + 10 s, start + 120 s)`,
    then refuses. Another program can therefore take the lock to keep coordinators out while it works
    on the store;
  - waits 10 s for anything else (no note, a pid that is not running), then refuses.
  
  Every refusal names the holder's pid, role, since and deadline, and the lock path. A refusal with no
  usable note also names the filesystem as a possible cause, because `fcntl` locks are unreliable on
  WSL2's `/mnt/c`, SMB/NFS shares and Docker bind mounts. Ctrl+C during a wait ends it.
  
  **On by default whenever the workspace persists.** Opt out with `DEVFLARE_PERSIST_LOCK=0`, or with
  `createWorkspaceDevServer({ persistLock: false })`. `--no-persist` takes no lock. There is no
  manifest key on purpose: the manifest schema is strict, so a new key would make an older devflare
  reject the manifest. A lock file that cannot be opened for writing fails the start loudly, naming
  the path and the opt-out — a read-only lock file in particular, because SQLite would silently open
  it read-only and a read-only lock excludes nobody. Any other locking error fails the start too, and
  is never read as "held".
  
  **A programmatic `start()` that rejects keeps the lock.** Call `stop()` even when `start()` fails,
  as the CLI does. A `stop()` during `start()` makes `start()` reject at its next step, and waits for
  it (up to 30 s) before releasing the lock. `createWorkspaceDevServer` takes an optional second
  `deps` argument for tests.
  
  **A crash frees the lock, but that is not a guarantee the store is closed.** workerd is spawned
  non-detached, so a hard-killed coordinator can leave workerd running with the store open after the
  lock reads free. A tool that must know the store is closed should also check the coordinator's ports
  and processes.

## 1.0.0-next.98

### Minor Changes

- 0e03649: A `ref()` binding now names its real worker everywhere, not only in the dev server and the test
  contexts. Before this, a build or a deploy could emit a service binding to a worker called
  `<pending>`.
  
  ```ts
  bindings: {
  	services: { API: ref(() => import('../api/devflare.config')).worker }
  }
  ```
  
  **`loadConfig` resolves the refs a config declares.** A `ref()` binding reads its worker's name
  lazily: `service`, `scriptName` and `className` returned `<pending>` until something called the
  ref's `resolve()`, and only the service-binding resolver behind the dev server and the test
  contexts ever did. So `vite build` through `devflarePlugin()`, `getCloudflareConfig()`,
  `getDevflareConfigs()`, `compileBuildConfig` and `devflare deploy` all compiled
  `"service": "<pending>"`, and a cross-worker Durable Object (`ref(...).COUNTER`) got `<pending>` as
  both its `class_name` and its `script_name`. Measured on a gateway shaped like the example above,
  under Bun and under Node, the build's `wrangler.jsonc` and the config `devflare deploy` writes now
  differ from before in that one field: `<pending>` becomes the referenced worker's name. Every other
  byte is unchanged.
  
  `loadConfig` resolves one level only: the config's own `services` and `durableObjects`, and those
  of every one of its `env` overrides. A referenced config's own refs are still resolved where that
  config is used, so nothing here can cycle. Resolving again later is free, because a ref caches its
  result.
  
  **Behaviour changes in `loadConfig`:**
  
  - It imports each referenced config. A ref whose import fails, or whose config has no `name`,
    makes `loadConfig` throw, naming the binding and the config that declares it, with the original
    error as the `cause`. Before, it emitted `<pending>` silently.
  - That includes a ref that appears only inside an `env` override. A ref inside `env.production`
    whose import resolves only in production CI, for instance a generated config file, now makes
    `devflare dev` and `devflare types` fail, and `devflare doctor` report the config invalid, on a
    machine where that import does not resolve, whichever environment they run for.
  - A `ref(...).DO_NAME` binding that names a Durable Object the referenced config does not declare
    now fails, naming the binding. Before, it compiled `class_name: "<pending>"` silently.
  
  **The Vite plugin builds the worker a real `ref()` names, under Bun.** `ref().worker` was a Proxy
  whose `get` answered `service` and `__ref` while its `in`, `Object.keys` and spread answered
  nothing. Every config transformer that copies a binding with `{ ...binding }` therefore dropped
  `__ref`, and the resource resolver in front of both Vite paths is one of them. So `vite dev`
  through `devflarePlugin()`, and `getDevflareConfigs()`, never built the referenced worker at all.
  `service` and `__ref` are now real properties of the `.worker` function, so a copy keeps them and
  `Object.freeze` works on it. A `ref(...).worker('Entrypoint')` binding already carried `__ref` as
  an own key and was built before.
  
  A ref now serialises as `{ name, configPath }`, not as the config it imports. That config can hold
  refs of its own, and an unresolved ref throws when its `name` is read, so a `devflare config print`
  of a gateway whose printed bindings carry `__ref` would otherwise fail.
  
  **Bundling a referenced worker needs Bun.** Under Node, which is where `devflare dev` runs its Vite
  child and where a plain `vite dev` usually runs, no referenced worker is built, a warning names the
  binding, and no env file is read for it. Two things were wrong under Node before:
  
  - c12 loads a config through jiti there, and jiti rewrites a ref's `import(...)`, so `ref()` cannot
    read the config path and records `<pending>`.
  - `<pending>` was then resolved as a path, which pointed at the gateway's own directory. The
    gateway's `.env` and `.dev.vars` were read as the referenced worker's: they could fail on the
    worker's required variable, or lay the gateway's secrets over its vars.
  
  A ref whose config path is unknown is now treated as having none, on every path.
  
  **A referenced worker is never built into this app's output.** It is deployed from its own
  config, so:
  
  - A `devflarePlugin()` build binds it by name and, as before, does not build it. The build never
    sees the worker's vars.
  - Every auxiliary worker devflare produces for a `ref()` binding now carries `devOnly: true`, as
    does each helper worker it brings. `AuxiliaryWorkerConfig` gains the optional `devOnly` field for
    this. In `@cloudflare/vite-plugin` 1.63.1, the version devflare tests with, an auxiliary worker
    marked `devOnly` runs in `vite dev`, while `vite build` builds no environment for it, writes no
    `wrangler.json` for it, and leaves it out of the deploy config.
  - `getDevflareConfigs()` cannot tell `vite dev` from `vite build`, so it never lays a referenced
    worker's `.dev.vars` over its vars, at any depth: a worker the referenced worker binds is
    resolved the same way. The worker's `env.NAME` vars resolve in the same mode as the main
    config's: dev for the default `'offline-local'` strategy, build for `'remote'`. One declaration
    therefore resolves the same way in the gateway and in the worker it binds.
  - `vite dev` through `devflarePlugin()` still gives the referenced worker its `.dev.vars`, as
    `devflare dev` does. That path resolves service bindings in serve mode only.
  
  A version of `@cloudflare/vite-plugin` that lacks the `auxiliaryWorkers[].devOnly` option ignores
  it and builds every auxiliary worker into `dist`. Devflare's peer range admits older 1.x releases.
  With one of those, a referenced worker's committed `.dev()` fallback values reach `dist`, exactly as
  the main config's already do under `'offline-local'`. Its `.dev.vars` secrets reach `dist` with no
  version.
  
  **Behaviour change for `getDevflareConfigs()` with a binding that was already built:** under Bun, a
  `ref(...).worker('Entrypoint')` binding was built into `dist` on `vite build`, carrying its local
  env, `.dev.vars` included. It is now `devOnly`, and its vars carry no `.dev.vars`.
  `getCloudflareConfig()` no longer bundles referenced workers it never returned.

## 1.0.0-next.97

### Patch Changes

- e3f5f3b: Fix a workspace Vite app's `platform.env` reading another app's `.env` over its own.
  
  `devflare workspace dev` copies each app's `.env` into its own process environment as it loads
  that app's config. When devflare resolves a config's `env.NAME` vars it ranks those copies below
  that config's own `.env` files. A Vite app's Vite child inherited the same values as ordinary
  environment, though, and there they outranked the app's own `.env`. So when two apps' `.env` files
  set one name, the app's workers read the app's own value, and `platform.env` read the other app's.
  
  The coordinator now tells the Vite child which of the values it inherits were copied from a `.env`
  file, in a new variable, `DEVFLARE_COPIED_DOTENV_NAMES`. It carries the names only, never values.
  devflare's SvelteKit `handle` ranks those values as the coordinator does. A copied value still fills
  a name the app's own `.env` files lack, and a value from the shell that started the coordinator
  still outranks every `.env` file.
  
  **Behaviour change:** in that case, `platform.env` (and SvelteKit 3's `cloudflare:workers` `env`)
  now serve the app's own `.env` value, which its workers already had. The same holds when something
  in the Vite child, `vite.config.ts` say, writes one of those names into `process.env` before the
  first request: the handle records the written value as the copy, so `platform.env` reads the app's
  own `.env` value where it used to read the written one. Otherwise nothing changes:
  
  - The Vite child's `process.env` holds the same values as before, so app code and `vite.config.ts`
    see the same environment.
  - A workspace app's manifest `env` still wins, as documented.
  - A copied value for a name devflare sets itself on the Vite child (`DEVFLARE_*`, `FORCE_COLOR`)
    is not ranked as a copy, since devflare may have replaced it there. It ranks as before.
  - The Vite plugin resolves the config while `vite.config.ts` is evaluated, before the handle
    records anything. Its context, `.devflare/wrangler.jsonc` and the workers it binds still rank
    those values as before; none of that reaches `platform.env`.
  - The coordinator resolves each app before it copies the `.env` of the apps listed after it, while
    the Vite child inherits every app's. So an optional or `.dev()` `env.NAME` that an app's own files
    lack still reads a later app's value in `platform.env` and its fallback in the workers. A required
    one fails in the coordinator.
  
  The workspace manifest's documentation of `env` now also says that a var a config computes from a
  manifest key, or declares as `env.NAME` with one as NAME, differs between the Vite child and the
  app's workers, as bindings already did.

## 1.0.0-next.96

### Patch Changes

- d22f901: Resolve `env.NAME` vars on the dev and test surfaces that still handed them over as devflare's
  internal descriptor object, and read each config's own `.env` before another config's.
  
  - **A worker reached through a service binding** (`ref()`), under `devflare dev`, `devflare
    workspace dev` and `createTestContext()`. Its `env.NAME` vars are now resolved, and the
    `.dev.vars` beside its own config is applied, as wrangler does for each worker. Before, the
    descriptor object was handed to Miniflare as the binding's value, and `devflare dev` failed to
    start with a `ZodError` ("expected string, received object"). A required var with no value now
    fails with `EnvVarResolutionError`, naming the worker and its config, and `devflare dev` waits
    for the `.env` beside that worker's config to change, as it already did for the main config.
  - **A config's own `.env` now outranks a value devflare copied in from another config's.**
    `loadConfig` copies each config's `.env` into `process.env`, so the second app of a workspace
    read the first app's value for a name both files set (and a referenced worker would have read
    the gateway's). The environment the process was started with still outranks every `.env` file,
    and a copied value still fills a name the config's own files do not set. A workspace SvelteKit
    app's Vite child is not covered: it inherits the copied values as its environment.
  - **`createOfflineEnv()` and `createOfflineBindings()`** now resolve `env.NAME` vars from
    `process.env` in dev mode. `.dev()`, `.default()`, `.optional()` and `.parse()` apply, and no
    `.env` or `.dev.vars` file is read. Before, the env held the descriptor object.
  
    **Behaviour change:** these now throw `EnvVarResolutionError` where they used to return. A test
    whose config declares a required `env.NAME` var must set it in `process.env`, or give the
    descriptor a `.dev()` or `.default()` value.

## 1.0.0-next.95

### Patch Changes

- ea9f171: Fix `devflare dev` and `devflare workspace dev` treating a Vite child as stopped as soon as it
  had been sent `SIGTERM`, on macOS and Linux.
  
  The stop waited on `ChildProcess.killed`, which Node and Bun set the moment a signal is sent,
  not when the child exits. So it returned at once, before Vite had shut down, and the `SIGKILL`
  meant for a child still running three seconds later was never sent. Stopping now waits for the
  spawned child to exit, and sends it `SIGKILL` if it is still running three seconds after
  `SIGTERM`.
  
  Stopping also no longer sits out a three-second wait for a child that had already exited before
  the stop began listening for its exit, as one did on Windows when it exited while `taskkill` was
  still running.

## 1.0.0-next.94

### Patch Changes

- 5ff30d8: Fix `platform.env` in a SvelteKit app under `devflare dev` and `devflare workspace dev`: a var
  declared as `env.NAME` now arrives as its value, and the app's `.dev.vars` is applied. The
  SvelteKit handle in the Vite child read the config without resolving it, so such a var reached
  the app as devflare's internal descriptor object instead of the string a worker gets, and
  `.dev.vars` entries were missing altogether.
  
  The handle now resolves the config through the same step as the dev coordinator, the workspace
  coordinator, Miniflare started from a config, and the test contexts. A required `env.NAME` var
  with no value no longer reaches the app as the descriptor object: on that request every binding
  read throws `EnvVarResolutionError`, naming the variable. Once `.env` supplies the value, the
  next request reads it without a restart.

## 1.0.0-next.93

### Minor Changes

- 9954043: `env.dispose()` waits for the `waitUntil()` work `cf.worker.fetch()` left running before it shuts
  the runtime down, and reports what went wrong with that work by request.
  
  - **What changed.** `cf.worker.fetch()` (and `get`, `post`, `put`, `delete`, `patch`) still
    returns when the handler resolves. Before, `env.dispose()` then shut Miniflare down underneath
    any `waitUntil()` work still running, so a binding call that work made afterwards failed with
    `ECONNRESET`, and Bun reported an anonymous "Unhandled error between tests" that failed a file
    whose tests had all passed. `env.dispose()` now waits for that work first, for up to 2 seconds,
    then tears down.
  - **Work that settles before `env.dispose()` is left to Bun.** Nothing is attached to a
    `waitUntil()` promise when it is registered, and `env.dispose()` reads each promise's state with
    `Bun.peek.status`, which attaches nothing, so Bun still decides what an unhandled rejection is.
    It fails the running test, unattributed, as it did, and a rejection the handler awaited and
    recovered from is still not reported. Promise subclasses, such as SDK clients'
    `APIPromise`, are treated the same way.
  - **A thenable that is not a Promise is now resolved when it is registered**, as workerd's
    `waitUntil()` does. Before, it was stored and never called. The promise that produces is
    `waitUntil()`'s own, so nothing in your code can handle its rejection.
  - **Work still running when `env.dispose()` starts is reported by `env.dispose()`.** If it
    rejects while dispose waits, `env.dispose()` throws a `WaitUntilError` after teardown, such as
    `waitUntil work started by cf.worker.fetch(GET http://localhost/api/trash) rejected while
    env.dispose() was waiting for it: …`, with the original error as its `cause`. That includes a
    promise your code also handles elsewhere (`ctx.waitUntil(p); p.catch(log)`) if it is still
    pending when dispose starts and rejects while dispose waits. If work is still running after
    the budget, `env.dispose()` tears down anyway and throws a `WaitUntilError` naming the request;
    a rejection from that work after the teardown is logged with `console.error` and fails no test.
  - **New: `env.dispose({ waitUntilTimeoutMs })`** sets how long to wait: 2000 by default, from 0
    to 2147483647, the longest delay a timer honours; anything else throws a `TypeError`. Raise
    the hook timeout to match, because Bun gives an `afterAll` 5 seconds by default:
    `afterAll(() => env.dispose({ waitUntilTimeoutMs: 10_000 }), 15_000)`. `env.dispose()` still
    accepts no argument.
  - **New exports from `devflare/test`:** `WaitUntilError` (for `instanceof`), with its
    `WaitUntilOrigin`, and the `EnvDisposeOptions` type.
  - **Each test context drains only its own work.** Work from an earlier context that was never
    disposed is not waited for or blamed on the next one; creating the next context logs which
    requests started the work still pending.

## 1.0.0-next.92

### Patch Changes

- a47663a: Fix `devflare workspace dev` leaving each Vite app running after it stops, on Windows.
  
  The coordinator stopped a Vite child with a plain `kill()`. The child is a `bunx` shim, and on
  Windows that ends only the shim: Vite, and the workerd its Cloudflare adapter starts, kept
  running and kept the app's port. Stopping now ends the whole process tree with `taskkill`, as
  `devflare dev` already did for its own Vite child. If a child has still not exited three seconds
  later, the workspace logs a warning naming the app, its pid and the port it may still hold. On
  other platforms the child is sent `SIGTERM`, as before.
- 17d07cf: Fix `devflare workspace dev` dropping a Vite app's per-app `env`.
  
  A manifest accepted `env` on a `vite: true` app (a SvelteKit app, say) and gave it only to that
  app's workers in the shared instance. A Vite app is not served by those workers: its Vite child
  reads the app's config itself and builds `platform.env` in its own process. So the values never
  arrived there, and a config reading `process.env.API_ORIGIN` answered with its own default.
  
  For a Vite app, `env` now also reaches the Vite child:
  
  - **Its process environment.** Each entry is set there, over anything inherited from the shell, so
    the app's `devflare.config.ts`, which the child evaluates, reads it from `process.env`. The child
    still inherits the coordinator's environment as before, except `DEVFLARE_INJECTED_VARS`, which
    devflare now sets per child.
  - **`platform.env`.** devflare's SvelteKit `handle` layers the entries over the config's `vars`,
    as the workspace already did on the app's workers. That covers `event.platform.env` and, on
    SvelteKit 3, the `cloudflare:workers` `env`.
  
  The coordinator's own read of the config, which decides the bindings each app gets in the shared
  instance, still does not see `env` in `process.env`. So do not make the bindings a config declares
  depend on a value only the manifest's `env` sets: the coordinator and the Vite child would disagree
  about them. And the layering over `vars` is the `handle`'s alone: the custom `createHandle()`,
  which never serves config `vars`, and the `wrangler.jsonc` the Vite plugin generates carry only
  what the config itself puts in `vars`.
  
  **A manifest that sets a `DEVFLARE_*` key in any app's `env`, or `FORCE_COLOR` in a Vite app's,
  now fails to load.** Those names are devflare's own. It injects `DEVFLARE_*` values into an app's
  workers (the R2 presign secret and origin, when the app binds R2), and until now a manifest key of
  the same name silently replaced devflare's, which broke its own wiring. It also sets `DEVFLARE_*` values and `FORCE_COLOR`
  on the Vite child (bridge port, config path, …), which now receives `env` too. The error names
  the app and the key; rename the key. A worker app may still set `FORCE_COLOR`.

## 1.0.0-next.91

### Patch Changes

- 400c12d: Three fixes found during the toolchain upgrade.
  
  - **A missing config is reported as missing.** A project with no `devflare.config.*` now gets
    `ConfigNotFoundError` ("Config file not found in … Run 'devflare init' …"). Before, c12 handed
    back an empty config for a file that does not exist, and the error was "Worker name is
    required". This works whether the project's own c12 is 2.x or 3.x.
  - **`createMockArtifacts().get()` rejects a repo that does not exist.** It throws an
    `ArtifactsError` with code `NOT_FOUND`, as the Artifacts binding does, instead of resolving to
    `null`. A test that checked for `null` should now expect the rejection.
  - **`devflare types` writes a file Biome leaves alone**, under `biome format` and under
    `biome check`'s import sorting. Long imports, Durable Object members typed through `import()`,
    a long config path and a long `Entrypoints` union are broken across lines, an empty
    `DevflareEnv` is written `{}`, and the imports are one block in the order Biome sorts them. A
    service binding typed by another worker's interface is now written as an
    `import('…').Interface` type rather than a separate `import type` line, so two services whose
    interfaces share a name no longer import the same name twice. The output matches devflare's
    own style: tabs, 100 columns, single quotes, no semicolons. A project that formats with other
    settings will still reformat the file.

## 1.0.0-next.90

### Patch Changes

- c87c16a: Support SvelteKit 3 and `@cloudflare/workers-types` 5, and move devflare to zod 4 and c12 3.
  
  - **zod 4.** `configSchema`, exported from `devflare`, is now a zod 4 schema, and the published
    types import zod 4. Code that composes `configSchema` with its own zod schemas needs zod 4.
    Every config validates to the same value as before, and a missing `name` still reports "Worker
    name is required". Other validation messages now use zod 4's wording: an unknown key reports
    `Unrecognized key: "nope"` where it reported `Unrecognized key(s) in object: 'nope'`, and a
    wrong type reports `Invalid input: expected string, received number`.
  - **`@cloudflare/workers-types` 5.** The peer range is now `^4.20260426.1 || ^5.20261008.1`,
    and `devflare init` scaffolds 5.x. The test helpers' `ExecutionContext` (`cf.worker`,
    `cf.queue`, `cf.scheduled`, `cf.tail`, `cf.email`, `createMockTestContext`) has the members 5.x
    declares: `tracing.startSpan()` and `tracing.getActiveSpan()`, which follow the active span
    across awaits as workerd does; `exports`, which throws when you read an export; and `abort()`,
    which throws. The handler runs in-process, so there are no exports to reach and no request to
    abort. `createMockArtifacts` repo handles gain `info()` and the read methods. The hosted Images
    binding, in the test mock and in local dev, throws from `signedUrl()` and
    `createDirectUpload()`, as it does from the rest of the hosted API.
  - **SvelteKit 3.** devflare recognises a SvelteKit app whose Cloudflare adapter is configured in
    `vite.config.*` (SvelteKit 3) as well as in `svelte.config.*` (SvelteKit 2). Under
    `devflare dev` with `@sveltejs/adapter-cloudflare` 8, `cloudflare:workers` gives the app the
    `env`, `waitUntil` and `tracing` of the request devflare's handle is serving. Reading `env`
    outside a request throws an error that names the handle. `exports` throws and the `cache`
    methods reject, because both need workerd. In that mode the handle leaves `event.platform`
    unset, as the adapter does in production. SvelteKit 2 apps still get `event.platform`, and under
    `devflare dev` its `context` now has the test helpers' members: `props`, `tracing`, an
    `exports` that throws when you read an export, and an `abort()` that throws. Code that
    feature-detects with `platform.context.exports?.X` now throws in dev instead of getting
    `undefined`.
  - **c12 3.3.4** (was 2.0.4) loads `devflare.config.*` and `devflare.workspace.*`. Left to
    itself, c12 3 under Bun on Windows hands a reload the config from before the edit. devflare
    removes the config file from Bun's module cache after each load, so `devflare dev` still
    picks up an edited config. A module the config imports is not re-read on reload, as before.
  - **Dependencies.** devflare no longer declares `citty`, `defu` or `fast-glob`, which it never
    imported. It now requires wrangler `^4.149.0` and miniflare `^5.20261006.1-alpha`, the pair
    released together.

## 1.0.0-next.89

### Patch Changes

- 6633df4: Move to Miniflare 5 (`^5.20261006.0-alpha`) and Wrangler `4.148.0`, the release paired with it.

  The reason is cloudflare/workers-sdk#15552. Miniflare's `SynchronousFetcher`, the synchronous
  channel behind devflare's bridge calls, signalled "a reply is ready" with a bare flag, so a late
  wake-up for one request could be taken as the reply to the next. Miniflare 5 publishes each
  request's generation and waits for its own. A unit test now fails if the Miniflare devflare
  resolves lacks that handshake.

  Miniflare 5 changed its options API, and devflare translates its options into the new shape in
  one place. These behaviours change:

  - **Node 22.12 or newer is now required** (`engines.node` was `>=20`). Miniflare 5 and Wrangler
    4.148 need Node 22; Puppeteer 25, Rolldown 1.2 and Vite 8 need 22.12 on that line.
  - A `createTestContext()` with cross-worker service or Durable Object bindings now gives the main
    worker everything its config declares. Its `compatibilityFlags`, queue producers, Hyperdrive,
    streaming tail consumers and AI Search bindings used to be left where Miniflare ignores them,
    so that worker ran without them.
  - When persistence is on, Miniflare 5 keeps every resource under the one persistence root, so
    more state survives a restart. The dev server now also keeps rate-limit, Secrets Store and
    Flagship state. The bridge (`persist`) now also keeps Cache API, rate-limit and Secrets Store
    state, which it used to reset.
  - A line workerd writes that is not JSON now reaches the dev logger as an ordinary log line, even
    when it came on stderr: Miniflare 5 no longer says which stream a line came from. Workerd's
    fatal-crash reports still arrive as errors.
  - A file-backed worker whose module rules meet a dynamic `import()` with a non-literal specifier
    is refused at startup, as Miniflare 4 refused it.
  - The `ctx` that `cf.worker`, `cf.queue`, `cf.scheduled`, `cf.tail` and `cf.email` pass to a
    handler now has an untraced `ctx.tracing`, so handlers that open spans run unchanged.

  These keep their behaviour through a new mechanism:

  - `server.httpsKeyPath` / `server.httpsCertPath` are read by devflare and handed to Miniflare as
    contents, with Miniflare 4's rules: both files are needed, and relative paths resolve against
    the directory devflare runs in.
  - `server.liveReload` is served by devflare's dev gateway, because Miniflare 5 removed its own
    live reload. The client still dials `/cdn-cgi/mf/reload`.
  - Local Secrets Store values reach the worker through a service binding. Miniflare 5 removed
    wrapped bindings.

  Notable dependency majors: puppeteer-core 25, @puppeteer/browsers 3, execa 10, chokidar 5,
  es-module-lexer 3, magic-string 1 and Rolldown 1.2, plus TypeScript 6 as the runtime
  `typescript` dependency.

## 1.0.0-next.88

### Minor Changes

- cf5cbd7: Stop the browser shim from killing a live browser session 60 seconds after acquiring it, and make a dead Chrome fail the client fast instead of hanging it for three minutes.

  `puppeteer.launch(env.BROWSER)` handed back a browser that worked for exactly `keep_alive`
  milliseconds — 60 seconds by default — and was then closed underneath whatever was still using
  it. Any render slower than that failed, and the failure arrived in the least useful shape
  available: the client's socket stayed open with Chrome gone behind it, so the next command
  resolved to nothing at all and the caller waited out puppeteer's full `protocolTimeout`. The
  tell was a `Browser.close timed out` after 180 seconds on a browser that had in fact been dead
  for two minutes.

  Both halves come from the same root cause, which is a topology the code had stopped describing.
  The `BROWSER` binding is a workerd script that upgrades an outgoing fetch **straight to Chrome's
  own DevTools port** — it does not relay through the shim's websocket server, so the shim never
  sees the client's socket open, carry traffic, or close. The shim nevertheless decided whether a
  session was in use by reading a `connectionId` that only its own (unreached) upgrade handler
  ever set. The field was permanently absent, the idle reaper's `if (no connection)` guard was
  permanently true, and every session was reaped on schedule.

  - **The reaper now reaps what it is for.** The idle timer exists only while nothing is attached,
    rather than being armed always and re-checking at the moment it fires — so "attached" and
    "armed" can no longer disagree. The binding worker reports both edges over HTTP, which is the
    only way the shim can learn them on this topology: `GET /v1/session/<id>?attach=1` when it
    connects, and a new `POST /v1/session/<id>/release` when either end of the relay closes. A
    release restarts the `keep_alive` countdown rather than closing immediately, matching Browser
    Rendering, so a session can still be reconnected to by id before it expires. A session whose
    Chrome exits — `browser.close()`, a crash, a kill — is closed on puppeteer's own
    `disconnected` event, so the common ending needs no report at all.
  - **A CDP command can no longer vanish.** When Chrome's socket is not open the binding worker
    closes the client's end with `1011` and a reason, instead of returning from the message
    handler having forwarded nothing. puppeteer registers a callback per message id and has
    nothing to resolve it with; there was no reply, no error frame and no close event, so the
    caller blocked for the full 180-second default. It now fails at the call site.
  - **The DevTools upgrade to Chrome is bounded** at the same 5s as the session lookup beside it,
    which had been bounded since it was written. A wedged Chrome could previously hold the upgrade
    open indefinitely.
  - **`/v1/limits` stops lying.** `maxConcurrentSessions: 10` was a hard-coded literal next to an
    acquire path that launched Chrome without any ceiling at all. It is now enforced — the figure
    reported and the figure applied are one value — and an acquire past it answers `429` rather
    than a browser. The ceiling is configurable via `maxConcurrentSessions` on `createBrowserShim`,
    and reserves a slot across the launch, so simultaneous acquires cannot overshoot it between
    the check and the insert.
  - Closing a session no longer closes its browser twice under the `disconnected` its own close
    causes, and a Chrome that refuses to close is reported rather than swallowed and no longer
    aborts the shutdown sweep partway through.

  The session lifecycle moved into `src/browser-shim/sessions.ts`, behind an injected launcher.
  That is why none of the above was caught: the shim server downloads Chrome before it will
  listen, so acquire, close, the idle timer, the concurrency ceiling and the close path could only
  ever be reached by running a dev server, and nothing exercised any of them.

  Known gap: a worker that dies without running its close listeners leaves a session attached
  until Chrome exits on its own. It is bounded by the concurrency ceiling and by the shim's
  shutdown sweep, and it closes for good only if the binding worker relays through the shim's own
  websocket endpoint rather than dialling Chrome directly.

## 1.0.0-next.87

### Patch Changes

- cb15875: Report a deploy as successful only when something OBSERVED the upload, so a run that uploaded
  nothing fails instead of printing `Deployed successfully!`.

  Measured in production on 2026-09-03 (devflare `1.0.0-next.86`, wrangler `4.128.0`, a Linux CI
  runner): `devflare deploy --prod` ran `bunx wrangler deploy` for a Worker that did not exist on the
  account. Wrangler printed its version banner and nothing else — no `Total Upload`, no
  `Deployed … triggers`, no version id — and exited `0`. Devflare's own preview-registry sync then
  warned with Cloudflare error `10007 This Worker does not exist on your account`, and the command
  finished `[success] Deployed successfully!`, exit `0`. The Worker still did not exist afterwards.
  The CI job was green.

  The single failure branch was `deployProc.exitCode !== 0`, and **a zero exit code is not evidence of
  an upload**: wrangler exits 0 on a dry run, on an aborted deploy, and on that run. Every
  `resolveVersionIdFrom…` fallback threw into `versionRecoveryDiagnostics`, which was collected and
  then never printed by anything. The one check that would have caught it — "wrangler did not return a
  version id, so devflare cannot prove which version Cloudflare accepted" — sat behind
  `DEVFLARE_VERIFY_DEPLOYMENT`, an opt-in that was off.

  That check is now **always on**, and it is the deploy's terminal rule: reaching the end without a
  resolved Worker version id is a failure, exit `1`, whatever wrangler's exit code said.
  `DEVFLARE_VERIFY_DEPLOYMENT` still opts in to the extra control-plane round-trips _on top_ of it
  (confirming the version record exists and that a deployment references it); it never was, and is no
  longer read as, the switch that decides whether an upload happened.

  The failure now says which of four things occurred, read from the ND-JSON wrangler appends to
  `WRANGLER_OUTPUT_FILE_PATH` — the only in-band record devflare has, since wrangler is spawned with
  `stdio: 'inherit'` and its console never reaches this process:

  - wrangler wrote no structured output at all, so it exited before reaching its deploy command;
  - wrangler ran but recorded no `deploy` / `version-upload` entry, so it exited without uploading;
  - wrangler recorded that entry with a null version id — what it writes for a dry run or an aborted
    deploy;
  - wrangler recorded its own `command-failed`, quoted verbatim.

  Each is followed by what every Cloudflare fallback reported (previously dropped on the floor), or by
  a note that no account id resolved so the API cross-check never ran, plus the path to wrangler's own
  debug log for that run where it wrote one. On a deploy that recovers through a fallback, those same
  diagnostics are now printed dimmed rather than discarded.

  **The legitimate unchanged-bundle case is unaffected.** When the built Worker and its configuration
  are identical to what is already live, Cloudflare keeps the existing version; devflare resolves the
  id from the current active deployment, prints its existing verification note, and exits `0` — the
  deploy is proven, it simply proves the version that was already there.
  `DEVFLARE_REQUIRE_FRESH_PRODUCTION_DEPLOYMENT` still turns that into a failure for callers that need
  a new version. A deploy also still needs no Cloudflare credentials: wrangler's own structured output
  is sufficient evidence on its own, and is checked first.

  Classified `patch` because nothing in the public API changed and this is a bug fix — but it is a
  behaviour change worth reading twice: a pipeline whose deploys were silently doing nothing will
  start failing, which is the point.

  Graded by a unit suite over the structured-output read and the failure message, and by four
  integration cases: the production incident reproduced end to end (exits `1`, never prints
  `Deployed successfully!`), wrangler's own deploy record accepted with no Cloudflare request at all,
  a null-version-id record rejected as the dry-run/abort it is, and the unchanged-bundle path still
  succeeding with its note. Eleven mutants were built against them; all eleven died, and the precise
  one — re-gating the new check behind `DEVFLARE_VERIFY_DEPLOYMENT` — dies to the two new integration
  cases and to nothing else in the deploy suite.

## 1.0.0-next.86

### Patch Changes

- 437a6f9: Return the app worker's answer to a WebSocket upgrade verbatim, so a route that REFUSES one refuses
  it to the browser instead of handing the browser devflare's internal bridge socket.

  In worker mode the gateway forwards an unmatched WS upgrade to the app worker, and it kept the
  answer only when that answer was `101` with a `webSocket`. Everything else — the 401 from an expired
  token, the 403, the 404, the 500 — was discarded on the floor, and the request fell through to
  `handleBridgeWebSocket`, devflare's own RPC socket. So the browser was told `101`: it believed it
  had reached its own route, opened, and spoke its own protocol at devflare's bridge dispatcher, which
  answered every frame with

  ```
  ERROR  [Gateway] Error: SyntaxError: Unexpected token 'p', "ping" is not valid JSON
  ```

  once per liveness probe, roughly every 11-15s, while the real refusal never arrived anywhere. A
  client cannot retry, re-authenticate or report an error it was never given, and the log named
  `JSON.parse` rather than either party.

  The fallback is now gone rather than special-cased, because it could never have been right: the
  bridge socket belongs to the Node-side bridge client, and that client cannot coexist with an app
  worker. `APP_SERVICE_BINDING` is non-null only when `shouldRunMainWorker` is true, which requires
  `!enableVite`, while the Node bridge client IS the Vite/SvelteKit dev handle dialing
  `ws://localhost:<bridgePort>`. Worker mode has no bridge client to serve. That also holds
  per-gateway inside a workspace, where each app builds its own. Two things follow: an app that
  serves its own WebSocket at any path — `/` included — now keeps it, and a gateway built with an app
  binding miniflare did not bind answers 500 and says so rather than quietly upgrading the caller
  into the bridge.

  The dispatcher no longer reports the residual case as a raw `SyntaxError` either. A text frame that
  is not JSON is not a bridge frame, which means the peer is not a devflare client; it now says that,
  with a truncated preview of the frame, and keeps the `SyntaxError` as the `cause`. Nothing is
  swallowed — the diagnostic just names the situation instead of reading like a devflare
  serialization bug.

  Covered by two tests alongside the pass-through they are the other half of: one asserts the app's
  own 401 (body included) reaches a caller carrying the upgrade header, the other that a real browser
  socket to a refused route fails its handshake rather than opening. Both fail against the previous
  gateway — the first read 400, the second opened — and the happy path, where two tabs share one DO
  through the app route, is unchanged.

## 1.0.0-next.85

### Patch Changes

- c5ab77e: Carry `namespaceId` through to Miniflare, so a config declaring `bindings.rateLimits` can start a
  local runtime at all.

  Miniflare's rate-limit option grew a required `namespace_id` in 4.20260730.0 — counters are keyed by
  the namespace rather than by the binding name, so two bindings on one namespace share a limit and
  one binding name pointing at different namespaces stays isolated. Devflare kept emitting the older
  `{ simple: { limit, period } }` and dropped the authored `namespaceId` on the floor. That is not a
  limiter that behaves oddly: options are validated in the constructor, so the whole session died at
  boot with `Unexpected options passed to new Miniflare() constructor` naming
  `namespace_id: undefined`, taking every other binding down with it. Any `devflare dev` or
  `createTestContext()` on a config with a rate limiter was unusable.

  The wrangler compiler was never wrong — it has always mapped `namespaceId` → `namespace_id` and
  emitted the `ratelimits` array correctly. Only the Miniflare-options side dropped it, and it dropped
  it in THREE places, because the same eight-line mapping had been copy-pasted into the dev server,
  the bridge, and the test harness. Fixing one would have left the other two, so they now all call the
  one `buildRateLimitsConfig`. That asymmetry is also why it shipped: a consumer verified the emitted
  wrangler config, and nothing on either side of the review had ever booted a local runtime with a
  rate limiter in it.

  **The dependency floor stays at `^4.20260424.0`.** The range spans both schema generations, so the
  question is whether emitting `namespace_id` breaks the older one — and it does not: that schema is a
  plain non-strict `z.object`, which strips the unknown key. Verified against the installed dists
  rather than assumed — 4.20260424.0 and 4.20260625.0 both parse the field away and boot, 4.20260730.0
  requires it. Emitting it is therefore correct across the whole declared range, and raising the floor
  would fix nothing while forcing a second miniflare and a second workerd alongside the copy wrangler
  pins exactly. One caveat worth knowing: below 4.20260730.0 Miniflare keys its counters by BINDING
  NAME, so two bindings sharing a namespace do not share a limit locally on those versions. Deployed
  behaviour is unaffected — that has always come from the wrangler config.

  Covered two ways, because on the pinned floor those two are not the same test. A unit assertion pins
  the built options to the authored `namespaceId` (including two bindings on a shared namespace) and
  fails without the fix; an integration test boots `createTestContext()` on a config with two rate
  limiters and asserts the limiter actually enforces — which is the boot that was missing, and which
  starts catching the omission itself the moment this repo's own miniflare floats past 4.20260730.0.
  Worth naming as the deeper cause: the lockfile here pins 4.20260424.0 while `^4.20260424.0` floats
  every fresh consumer install onto the newer schema, so devflare's suite was not running what its
  users run.

## 1.0.0-next.84

### Patch Changes

- a74e46f: Say so when Cloudflare owns a declared DNS record, instead of failing with its error code.

  Enabling Email Routing or onboarding a sending domain makes Cloudflare write AND LOCK records of its
  own, and one of them lands on a name a config legitimately wants: the DMARC policy at
  `_dmarc.<domain>` sits at the zone apex, not under the `cf-bounce` subdomain the rest of the managed
  set uses. So a perfectly reasonable `dns: [{ type: 'TXT', name: '_dmarc', … }]` beside
  `emailSending.enable` collides with Cloudflare for the record — and a write to a locked record
  answers HTTP 400 code 1046, which reached the operator as a bare Cloudflare error naming neither the
  record nor the remedy.

  A deploy now reads the record's `meta` and, when Cloudflare owns it, reports what is actually live
  versus what the config declared and stops there. It does not throw, and the asymmetry with the
  ambiguous-record-set error beside it is deliberate: that one throws because guessing could DESTROY
  an unrelated record, while this one destroys nothing — it only means a value the config claims to
  control is not in effect, which must not block shipping the worker the deploy is about.

  For DMARC the warning says the part that is easy to miss: without your own `rua=`, aggregate reports
  go nowhere, so there is never any evidence on which to tighten the policy — and that is invisible by
  construction, because a domain with a working `p=none` looks exactly like one that is collecting.

  A locked record whose content already MATCHES the declaration stays an ordinary converged result
  rather than a warning; `meta` is opaque in Cloudflare's published schema and these keys are observed
  rather than documented, so a record that says nothing about itself is treated as ordinary.

## 1.0.0-next.83

### Patch Changes

- 9f93d43: Stop the outbound-email loopback listener from holding `devflare dev` open at shutdown.

  Its `close()` called only `server.close()`, which refuses NEW connections and then waits out every
  socket still open. The composed worker posts its deliveries to that listener over a keep-alive
  connection, and `disposeDevServerState()` awaits this close — so one connection still open at
  teardown stalled the dev server's exit for as long as that socket happened to live.

  The open connections are now dropped first, the same fix the runtime-status listener took: a send
  cut off at shutdown beats a dev server that will not exit.

  Two things about bun the fix has to know, both measured here. `closeAllConnections()` has to come
  BEFORE `close()` — Node honours either order, bun's `node:http` only the first, and called after it
  still waits the full socket lifetime (1ms against 2973ms). And bun's version takes the listener down
  with the connections, so the `close()` that follows reports `ERR_SERVER_NOT_RUNNING`; that code is
  the outcome this asked for rather than a failure, and is read as success.

  Covered by a test that MEASURES the close against a request holding the socket, because the defect
  never failed a close — it finished, seconds late.

## 1.0.0-next.82

### Minor Changes

- 1a8bd5c: Tell a reloading runtime apart from a dev server that is not running, so a mid-reload request stops
  500ing with someone else's error.

  The bridge an app connects to is served from INSIDE the workerd runtime, so every reload of that
  runtime is a bridge outage — an HMR worker change, a config change, the watchdog rebuilding a
  runtime that died. The connect already retried through those, but on a flat 3s budget, and that
  budget was never able to be right. It had to cover a rebuild the dev server itself needs longer than
  6s just to DECLARE (three probes at 2s, and only then the rebuild and the re-migration), while also
  failing fast when `devflare dev` is simply not running — because a long budget there hangs every
  request for its whole length. The app could not see the difference: both are a refused socket.

  **So ask something that survives the outage.** `devflare dev` now publishes a runtime-status channel
  on a loopback listener of its own, on an ephemeral port, and hands the URL to the app process it
  spawns. It is owned by the coordinator process rather than the runtime, which is the entire point —
  no workerd restart can take it away. The connect consults it on each failed attempt: while it says
  `reloading`/`starting`, the wait runs to a generous 30s and collapses back the moment it stops
  saying so; when it says `failed` (the watchdog spent its rebuild budget), `stopping`, or does not
  answer at all, the request fails immediately instead of sitting out an outage nobody is going to
  end. An app started outside `devflare dev` gets no URL, and behaves exactly as before.

  The state is settled per request against a live probe, not read from cached belief. A workerd that
  dies on its own leaves the reload queue idle and the watchdog needing three probes to notice, so
  every cached answer in that window would have said `ready` — which is the window this exists to
  cover.

  **And the failure no longer arrives wearing the wrong name.** A dev platform that could not be built
  used to be dropped, leaving `event.platform` unset; the request was still served, which is right,
  but anything that then read a binding hit the app's own "`<BINDING>` (D1) binding is missing. Run
  the app via `devflare dev`" — naming a cause that is not the cause, and prescribing a fix the
  developer has already applied. The platform is now always attached, and it is its `env` that
  refuses, with devflare's own error naming what actually happened ("the devflare dev coordinator is
  not answering, so nothing is going to bring the local runtime back — is `devflare dev` still
  running?") and the transport error kept as its `cause`.

  Serving continues either way, deliberately: an asset or a page that touches no binding has no
  business failing over a reload. The tradeoff is that an app treating a missing binding as a soft
  signal (`if (!platform.env.DB)`) now throws where it used to branch — in dev, with a coordinator
  that has just said the runtime is gone, a loud cause beats a silent fallback down a path nobody
  knew they were on. Protocol reads (`then`, `toJSON`, any symbol) still answer `undefined`, so
  logging or serialising the platform does not move the failure somewhere it cannot be read.

  Also fixed, found while in there: an auto-reconnect scheduled by a dropped bridge socket outlived
  the client that scheduled it. `disconnect()` set `autoReconnect = false`, but that flag is read when
  the reconnect is SCHEDULED, not when it fires — so a timer already pending went on to open a fresh
  socket for a client nobody held any more, a second into whatever came next. The timer is now
  tracked and cancelled.

### Patch Changes

- dd5d525: Create Email Routing DESTINATION ADDRESSES before the rules that forward to them — which is what
  sends the verification email somebody has to click.

  Creating a forwarding rule does not create the address it points at. Cloudflare accepts the rule
  against an address it has never heard of and then silently drops every message: no error, no bounce,
  no log. And because adding the ADDRESS is what triggers the verification mail, a deploy that created
  only the rule left the operator waiting for a link that could not arrive — which is exactly what
  happened.

  A deploy now ensures every address named by `emailRouting.rules[].forward` or
  `emailRouting.catchAll.forward` exists as a destination on the account, before creating any rule.
  Adding one is reported and warned about, because the rule is live and dropping mail until the click
  happens. An address that already exists but is UNVERIFIED warns too, rather than failing: the click
  belongs to whoever owns that mailbox and may be days away, and failing there would make a correct
  configuration unshippable until somebody read their email.

  Stubbed under `--dry-run` like every other zone mutation.

## 1.0.0-next.81

### Minor Changes

- 166a389: `eventSubscriptions` — declare which platform events Cloudflare publishes onto which Queue, and
  reconcile them at deploy.

  ```ts
  eventSubscriptions: [
    {
      queue: "email-events",
      source: {
        type: "email.sending",
        zone_id: "ZONE_ID",
        domain: "example.com",
      },
      events: ["message.delivered", "message.bounced"],
    },
  ];
  ```

  The queue is named rather than identified and Devflare resolves the id; declare it in
  `bindings.queues` and the same deploy provisions it first, because a subscription cannot create its
  own and Cloudflare offers no create-if-missing.

  **Matched on (source, queue), never on name.** A name is cosmetic, and one created by hand in the
  dashboard will not carry the name Devflare would have written — matching on it would add a second
  subscription beside the working one, and both would deliver, doubling every event onto the queue.
  Source objects are compared with their keys sorted, because Cloudflare is under no obligation to
  echo fields in the order they were sent and a raw JSON comparison would create a duplicate on every
  deploy. Nothing is deleted or updated: a subscription is a live delivery path, and changing which
  events it carries is a decision rather than a reconciliation.

  **`source` is a passthrough, deliberately.** Cloudflare publishes eight source types in its API
  schema and ships ten in wrangler, and Email Sending — generally available and documented since July
  2026 — appears in neither. A modelled union would reject sources that work, so the object is
  forwarded verbatim.

  That leaves the question of what to put in it for an undocumented source, and the honest answer is
  that guessing is not safe: the sample event payloads use camelCase while every verified request
  shape uses snake_case, so `zoneId` and `zone_id` are a coin flip that fails at deploy time inside a
  tool whose whole promise is that the config is correct. So Devflare does not guess and does not ask
  you to either — when a declared subscription matches nothing, it prints the `source` of every
  subscription the account already has, exactly as Cloudflare stores it. Create one in the dashboard,
  deploy once, and copy the field names out of the output.

  Two things that are easy to get wrong and are called out in the docs: `events` takes the SHORT form
  (`message.delivered`), not the `cf.email.sending.message.delivered` that arrives ON the queue — the
  prefixed form subscribes to nothing, silently. And preview deploys provision no subscriptions, for
  the same reason they provision no zone resources: a subscription is account-wide and would outlive
  the branch that made it.

## 1.0.0-next.80

### Minor Changes

- a20aa35: `zones['<domain>'].emailSending` — check, and optionally perform, Email Sending onboarding at deploy.

  Email Sending is a different Cloudflare product from Email Routing that happens to share a zone.
  Routing is INBOUND: what happens to mail arriving for the domain. Sending is OUTBOUND: whether a
  Worker's `send_email` binding may send from an address there. A domain that does both is onboarded
  to both, separately — and a subdomain gets its own DKIM key rather than inheriting the apex one.

  ```ts
  zones: {
  	'example.com': { emailSending: { enable: true } }
  }
  ```

  Declaring it makes every deploy CHECK: the domain must be onboarded and enabled, or the deploy fails
  and names both ways to fix it (`enable: true`, or `wrangler email sending enable <domain>`). That
  turns the failure mode from a silent one into a loud one — a binding that is fine in config and
  rejected at send time, on a domain nobody remembered to onboard.

  `enable: true` performs the onboarding. It is opt-in for the same reason `emailRouting.enable` is:
  Cloudflare writes AND LOCKS a set of DNS records in the zone — the `MX` and SPF `TXT` on
  `cf-bounce.<domain>`, a DKIM key at `cf-bounce._domainkey.<domain>`, and a DMARC policy at
  `_dmarc.<domain>`. Two consequences worth knowing: a record you declare under `dns` that collides
  with one of those is fighting Cloudflare for it, and a DMARC record may already exist and not be
  yours.

  DNS readiness is REPORTED, never waited on. Cloudflare writes the records at onboarding but they
  take minutes to propagate, so a fresh domain is legitimately unready for a while and failing there
  would fail a deploy that did everything right. A status of `ready` or `unlocked` passes — `unlocked`
  means the records are correct and only a managed lock was cleared — while `unconfigured` and
  `misconfigured` become a warning carrying Cloudflare's own error codes (`dkim.missing`,
  `spf.multiple`, and so on), because a sender whose DKIM never landed otherwise looks provisioned
  while every message fails authentication.

  Onboarding is stubbed under `--dry-run` like every other zone mutation. One caveat, stated plainly:
  Cloudflare's API schema declares key-based auth for these endpoints and omits API tokens, unlike the
  sibling send endpoints. If a token-authenticated onboarding is refused, the error says so and points
  at the `wrangler` command, which needs running only once.

## 1.0.0-next.79

### Minor Changes

- 587f86c: New top-level `zones` config: Email Routing rules and DNS records, declared per domain and
  reconciled at deploy. These are the first ZONE-scoped resources Devflare provisions — everything
  until now lived under `/accounts/{id}`, while a zone is a different identifier reached by a
  different lookup and gated by a different token scope.

  ```ts
  zones: {
  	'example.com': {
  		emailRouting: {
  			enable: true,
  			rules: [{ to: 'support@example.com', worker: 'example-api' }],
  			catchAll: { drop: true }
  		},
  		dns: [{ type: 'TXT', name: '_dmarc', content: 'v=DMARC1; p=none' }]
  	}
  }
  ```

  **Keyed by domain, not by zone id**, because a domain is what an author knows. Devflare walks the
  labels up to the apex, so `mail.example.com` is configured under its own name and its records land
  in the `example.com` zone. A relative record name resolves against the DOMAIN it was declared under
  rather than the zone apex — for a subdomain those differ, and the apex is the wrong place.

  **Reconciled, not replayed.** Rules match on the address they claim and records on type and name, so
  deploying twice is a no-op rather than a pile of duplicates. Nothing is ever deleted: a zone almost
  always carries rules and records the config never mentioned. A rule that exists but points somewhere
  else is REPORTED rather than rewritten — a live mail route edited by hand is more likely deliberate
  than stale. A declared DNS record is the opposite: it is rewritten to match, because that is what
  makes a staged DMARC rollout a config edit instead of a dashboard visit. Do not declare a record
  another system writes.

  **Enabling Email Routing is never inferred.** It rewrites the zone MX records, changing where all
  mail for the domain is delivered — too large a side effect to follow from someone adding a
  forwarding rule. `enable: true` is the authorization; without it, a zone with routing off fails the
  deploy and says what to do.

  `--dry-run` substitutes every zone mutation, enabling included, while the reads still happen — so
  the plan reflects the real mix of what exists and what does not, without a single write. Two other
  gaps closed alongside it: the dry-run plan was omitting Vectorize and Hyperdrive from its
  `Would create:` list, and `schema-types-email.ts` was never added to the type-documentation gate, so
  the most recent authoring mirror shipped unenforced.

  No permission work is needed: the token patterns Devflare already mints against cover zone-scoped
  DNS and Email Routing.

### Patch Changes

- 587f86c: Correct what `.absentInDev()` promises. It said the key is "omitted entirely in dev"; what it
  actually does — and always did — is omit the key when NOTHING supplies a value. A value that is
  genuinely present still wins, in dev as everywhere else.

  That is the intended escape hatch: a developer who deliberately exports a sender to point their
  machine at a real one gets it. But the absolute phrasing invited the pairing that defeats the
  descriptor entirely — writing the value into `.env.public`, which is committed, so it reaches
  every checkout and hands the exact placeholder to every laptop the descriptor exists to withhold.
  The documentation now says both halves, and a test pins the behaviour so the warning cannot
  quietly become false.

  No behaviour change.

## 1.0.0-next.78

### Minor Changes

- 45938ee: Two additions to config-time env vars: a `.env.public` tier meant to be committed, and an
  `.absentInDev()` descriptor for values a deployment must have and a developer must not.

  **`.env.public` — the tier you can commit.** Devflare now reads `.env.public`, `.env.dev` and `.env`
  from the config directory upward, in that order within each directory. Every other env file is
  conventionally git-ignored, which leaves values that are genuinely not secrets — a sender address, a
  support forwarding target, a public API origin — with nowhere to live but a deploy dashboard, invisible
  to the next person setting the project up. `.env.public` is deliberately the WEAKEST tier, so a
  committed default can never override the machine it is running on. Nothing validates the promise in the
  name: Devflare cannot tell a sender address from an SMTP URL with a password in it, so the filename is
  documentation of intent, not a guarantee.

  **`.absentInDev()` — required to build, absent to develop.** `env.NAME.absentInDev()` fails a build when
  the variable is missing, and in dev omits the key entirely rather than supplying anything. This is the
  third answer to "what if it is missing", and it exists because the other two are both wrong for a class
  of variable: `.optional()` lets a production build ship without it, and `.dev(value)` hands the local
  runtime a placeholder. The motivating case is a sender address — with none set, code that shape-checks
  its environment takes its cannot-send path, which is how local development returns a sign-in code in the
  response instead of mailing one nobody will read. Give it a placeholder and every laptop believes it can
  send. The inferred type is optional, because in dev the key genuinely is.

  Chaining is resolved rather than rejected: an explicit `.dev(value)` wins over `.absentInDev()` in dev
  (the one that names the mode wins), and `.default(value)` loses to it.

  Both are additive. Existing configs read the same files in the same order and resolve identically.

## 1.0.0-next.77

### Minor Changes

- 67feb43: Close the local email loop: an outbox to assert against, a real SMTP relay, a
  recipient pin, and an IMAP poller that feeds `src/email.ts`.

  **Outbox.** Every message a worker dispatches through a `sendEmail` binding is
  recorded and readable from `devflare/test`: `cf.email.outbox` (in dispatch
  order), `cf.email.sent()` (a mutable copy), `cf.email.clearOutbox()`, and
  `cf.email.onOutbound(cb)`. Each entry carries **both** representations — a
  structured `message` (`from`/`to`/`cc`/`bcc`/`replyTo`/`subject`/`text`/`html`/
  `headers`/attachment metadata) and the full `raw` MIME with its `size`, because
  assertions about generated headers or Cloudflare's 5 MiB cap can only be made
  against the document that actually travels.

  **Message builder parity.** `send()` now handles the whole Workers builder
  shape. An address may be a bare string, a `{ email, name }` object, or a list
  mixing both, in `from`, `to`, `cc`, `bcc`, and `replyTo`; `attachments` become
  `multipart/mixed` parts; the MIME is built exactly once so the recorded bytes
  are the delivered bytes. A named address previously reached the wire as
  `[object Object]`, and `attachments` were dropped entirely.

  **`send()` returns `{ messageId }`.** The local binding previously resolved
  `undefined`, contradicting its own `Promise<EmailSendResult>` type. The id it
  returns is the `Message-ID` stamped on the MIME. A test asserting
  `.resolves.toBeUndefined()` on a local send needs updating.

  **New top-level `email` config (local only, never compiled into Wrangler
  output).** `email.mode` selects what happens to a locally sent message:

  - `capture` (**default**) — recorded, nothing leaves the machine.
  - `relay` — recorded, then pinned and delivered over SMTP from the host process.
  - `live` — Devflare stands aside; the runtime binding performs the send.

  **The mode is never inferred from credentials.** A populated `email.relay.url`
  or `DEVFLARE_EMAIL_RELAY_URL` is inert until something explicitly selects
  `relay`, so a suite that happens to run on a machine with real mail settings
  cannot start sending real mail.

  **Relay + recipient pin.** `email.relay` takes an implicit-TLS SMTP URL
  (`smtps://user:pass@host:465`) and a required `relay.to`. Every address in
  `to`, `cc`, and `bcc` is rewritten to that one address at the binding boundary,
  on the assembled MIME — so worker code that hand-rolls its own document is
  pinned exactly like one that used the builder, and a developer laptop holding a
  production token still cannot reach a real user. The originals are preserved as
  `X-Devflare-Original-To`/`-Cc`/`-Bcc`, and every relayed message is stamped
  `X-Devflare-Dev-Relay: 1` (renameable via `relay.header`). The SMTP client runs
  in the host process; under `devflare dev` the composed worker posts each message
  to a loopback listener on 127.0.0.1, because workerd has no raw sockets.

  **Inbound poller.** `email.inbound` (opt-in, off by default) watches a real
  mailbox over IMAP (`imaps://user:pass@host:993`) and posts each new message at
  the same local endpoint `cf.email.send()` uses, so `src/email.ts` receives it
  exactly as Email Routing would. It **skips any message carrying the relay
  marker**, which is what stops a shared pin-and-poll mailbox from feeding every
  locally sent message back into the worker and looping forever.

  Every `email` field has an environment override:
  `DEVFLARE_EMAIL_MODE`, `DEVFLARE_EMAIL_RELAY_URL`, `DEVFLARE_EMAIL_RELAY_TO`,
  `DEVFLARE_EMAIL_RELAY_FROM`, `DEVFLARE_EMAIL_RELAY_HEADER`,
  `DEVFLARE_EMAIL_RELAY_REJECT_UNAUTHORIZED`, `DEVFLARE_EMAIL_INBOUND`,
  `DEVFLARE_EMAIL_INBOUND_URL`, `DEVFLARE_EMAIL_INBOUND_MAILBOX`,
  `DEVFLARE_EMAIL_INBOUND_INTERVAL_MS`, `DEVFLARE_EMAIL_INBOUND_TO`,
  `DEVFLARE_EMAIL_INBOUND_MARK_SEEN`. Only `DEVFLARE_EMAIL_MODE` changes what
  happens; the rest supply settings the selected mode needs.

  **Injection is closed at the shared writers.** Devflare composes headers and
  SMTP commands by concatenation, so caller text that reaches a header — subject,
  display name, custom header value, attachment filename, and every value the
  relay writes — is stripped of CR/LF, and an envelope address carrying CR, LF,
  `<` or `>` is refused before a socket is opened. Without that, a newline in a
  subject forges a `Bcc:`, a newline in `cc` pushes the relay marker out of the
  header block (breaking the inbound loop guard), and a newline in `from` smuggles
  a second `RCPT TO` past the recipient pin.

  `devflare/runtime` additionally exports `setEmailDeliverySink`,
  `clearEmailDeliverySink`, `createHttpEmailDeliverySink`, `buildEmailMessage`,
  and `EMAIL_MAX_MESSAGE_BYTES`. No existing export was removed or renamed, and an
  existing `bindings.sendEmail` config keeps working untouched.

## 1.0.0-next.76

### Patch Changes

- 1cfb463: Load a devflare config once per process in `createTestContext()`, instead of once per context.

  Resolving the config — evaluating the config module, then the env placeholders and `.dev.vars`
  overlay — cost 15–130ms depending on the project, and a suite creating a context per test file
  paid it every time. The config module was never actually re-read: the loader evaluates it once
  per process and returns that same instance afterwards, rewritten file or not. So the repeat work
  could only ever reproduce what the first call already had.

  The resolution is memoised per config path, which is now normalised first — autodiscovery answers
  in posix separators and an explicit path in the platform's, so one config file reached both ways
  used to load twice and produce two config objects.

  What the memo additionally holds still is the env / `.dev.vars` overlay, which no longer follows a
  change made between two contexts in one process.

- 5fcd74a: Cache the Durable Object bundle on disk, so a suite with Durable Objects can put more than one test file in one process.

  `createTestContext()` bundles the Durable Object class graph with `Bun.build` before the runtime
  boots, and it did so on every context. That is what kept a consuming suite to one test file per bun
  process: once the test runner has loaded a module on that graph, `Bun.build` will not re-read it
  and fails against an ordinary file with a misleading errno —
  `EISDIR reading file: .../store/d1.ts`, naming whichever graph module the tests also import.
  Reported against `1.0.0-next.74` on a monorepo whose Durable Objects import shared workspace
  packages; it does not reproduce on every project or bun build, so treat it as a hazard this
  removes rather than a law. Neither `bun test --isolate` nor `--parallel=N` avoided it: both reuse a
  worker across files, so every file after the first in a worker still failed. One process per file
  does avoid it, and multiplies the whole per-file setup cost by the file count.

  The bundle now lives under `.devflare/test-bundles/`. A process that starts with a warm cache never
  calls `Bun.build` at all, so the failure cannot arise; where it does build, the second context in
  that process reuses the result rather than repeating it.

  An entry is used only when nothing it depended on has moved. That covers the content of every file
  on the transitive graph — a Durable Object importing a shared module is the ordinary case, so
  tracking only the Durable Object sources would have served a stale bundle after a normal edit — and
  also what the bundler resolved THROUGH, which content alone cannot see: the `package.json` /
  `tsconfig.json` files above those inputs, and a listing of each directory they came from, so a
  newly added `mod.ts` beside an already-bundled `mod.js` counts as a change. The bundler version,
  devflare's version and the build options are part of the key too. What can still go stale is a
  resolver input that did not exist at build time and sits outside those directories — a
  `tsconfig.json` added further up, a newly installed package that shadows one; deleting
  `.devflare/test-bundles/` forces a rebuild.

  The cache sits beside the config rather than under `DEVFLARE_DIR`, so concurrent test slots with
  their own generated directories share one build instead of each paying for it. `.devflare/` is
  already the generated-state directory a project ignores, so nothing new needs ignoring.

  `devflare/test` also exports `__resetDurableObjectBundleCache()` and
  `__resetTestContextConfigCache()`, for a suite that rewrites the tree it is testing mid-process.

## 1.0.0-next.75

### Patch Changes

- 8c1284c: Stop the `[UNRESOLVED_IMPORT] Could not resolve 'fs/promises'` warning that rolldown
  printed on every `devflare dev` start-up for a dependency that imports a Node builtin
  **subpath**.

  The bundler's external list was hand-maintained and named only ~20 bare builtins, so
  every subpath — `fs/promises`, `stream/web`, `stream/promises`, `timers/promises`,
  `dns/promises`, `util/types`, `assert/strict`, `path/posix`, … — fell through it, as did
  whole builtins the list never gained (`timers`, `process`, `worker_threads`,
  `perf_hooks`, `diagnostics_channel`, `http2`, …). A dependency only has to
  `await import('fs/promises')` in a Node-only branch, as `@cloudflare/puppeteer` does, for
  the worker-compat transform to hoist it into a static import and turn it into a warning
  on every build.

  The list is now derived from the runtime's own `builtinModules`, so it cannot drift from
  Node's builtin set again. Rolldown already externalized these specifiers after warning
  about them, so the bundle it writes is byte-identical — only the warning goes away.

  One behaviour change worth knowing: a bare builtin name now resolves to the builtin even
  when an npm package of the same name is installed. That was already true for `fs`,
  `path`, `stream`, `crypto`, `events`, `util`, `url`, `assert` and the rest of the old
  list; it now also holds for the builtins it missed, `punycode` among them. Packages that
  only a non-Node host reports as builtins — Bun lists `ws` and `undici` — are excluded, so
  they keep being bundled from `node_modules`.

## 1.0.0-next.74

### Patch Changes

- 4c34bfb: Serve the endpoints `@cloudflare/puppeteer` 1.1.0 and later actually call, so `puppeteer.launch(env.BROWSER)` works again.

  The local Browser Rendering shim was built against `@cloudflare/puppeteer` 1.0.x and still
  served only its URLs. 1.1.0 moved every one of them without a major bump, so a current client
  never reached the shim at all — `launch()` failed at the first call with
  `Unable to create new browser: code: 404: message: Not found`, which is the shim's own 404
  travelling back through the binding.

  | client  | acquire                       | devtools websocket                          |
  | ------- | ----------------------------- | ------------------------------------------- |
  | ≤ 1.0.7 | `GET /v1/acquire?…`           | `GET /v1/connectDevtools?browser_session=…` |
  | ≥ 1.1.0 | `POST /v1/devtools/browser?…` | `GET /v1/devtools/browser/<sessionId>`      |

  Both generations are now served, on one route table, so which client version an app pins stays
  the app's decision rather than devflare's.

  The same release also dropped the transport's chunk framing — up to 1.0.7 every CDP message
  travelled as binary frames behind a 4-byte length header, with a keep-alive ping each second,
  and from 1.1.0 it is plain unframed JSON. Fixing only the paths would therefore have moved the
  failure rather than removed it: the session would open and then the first `Browser.getVersion`
  would arrive wrapped in a header the client no longer unwraps. The binding worker now picks its
  framing from the path the client connected on, which is exactly as reliable a signal, the two
  having changed in the same release.

  `/v1/sessions`, `/v1/history` and `/v1/limits` never moved and are untouched.

- 9a9431f: Return the browser shim's session and history lists in the envelope `@cloudflare/puppeteer` reads them from.

  `puppeteer.sessions(env.BROWSER)` and `.history(env.BROWSER)` both resolved to `undefined`
  against the local shim. The client does `JSON.parse(text).sessions` and `JSON.parse(text).history`
  — it has in every version it has shipped, and its own types say so (`SessionsResponse`,
  `HistoryResponse`) — while the shim answered with a bare array, so the field it looked for was
  never there.

  Unlike the endpoint move alongside this, that was never a version skew: it was equally wrong for
  every client. `/v1/limits` was already correct and is untouched.

  Anything reading `/v1/sessions` or `/v1/history` off the shim directly rather than through
  puppeteer now finds the array one field in.

## 1.0.0-next.73

### Patch Changes

- 48bab1b: Let the local Browser Rendering shim be moved off 8788, via `--browser-shim-port` / `DEVFLARE_BROWSER_SHIM_PORT`.

  The shim is a listener of its own beside the Miniflare runtime, and its port was only reachable
  from `createDevServer()` — never from the CLI. So two `devflare dev` servers that both declared a
  `browser` binding collided on 8788 no matter how their runtime ports were arranged, which is
  exactly the multi-instance setup `--runtime-port 8788` and `DEVFLARE_DIR` otherwise make possible.
  8788 is also a popular port to have already taken, being one off the 8787 runtime default.

  Both dev commands now take the port:

  ```bash
  bunx --bun devflare dev --runtime-port 8790 --browser-shim-port 8791
  DEVFLARE_BROWSER_SHIM_PORT=8791 bunx --bun devflare dev
  ```

  `workspace dev` reads the same flag as the FIRST port of its per-app block (each app that binds
  browser rendering listens on that plus its index), which otherwise starts at 9700. The flag beats
  the environment variable, and either one is rejected with a clear error rather than quietly
  falling back when it is not a usable port. Unset, both commands bind exactly as before.

## 1.0.0-next.72

### Patch Changes

- 4ac411f: Finish the `DEVFLARE_DIR` override — it was ignored on the path that actually runs.

  `1.0.0-next.71` routed the generated root through one resolver, but seven sites still built
  `.devflare` themselves, and one of them (`vite/plugin-context.ts`) is the dev-time writer — so
  setting `DEVFLARE_DIR` changed nothing observable: `wrangler.jsonc` and `vite.config.mjs` still
  landed in `.devflare`. Also fixed: the Vite plugin's log lines (which named `.devflare` while
  writing elsewhere), the workflow entrypoints, the DO bundles, the Miniflare persist directory, the
  workspace persist directory, and the adapter's `vite-build-output` staging directory.

  A test now enumerates every source file that builds a path from a hardcoded `.devflare` and fails
  on any that is not a documented exception (home caches, and `secrets.local.json`, which is authored
  input rather than generated output and must stay findable). That test is what caught the seven —
  an eyeball inventory had not.

## 1.0.0-next.71

### Minor Changes

- 8384f9e: Allow two devflare instances to run against the same app directory, via `DEVFLARE_DIR`.

  The generated-state root (`.devflare`) was a constant repeated across six modules and resolved
  from the process cwd, so every instance started in the same app wrote the same files — the dev
  Wrangler config, the composed worker entrypoint, the synthesized `vite.config.mjs`, the local
  data. Vite watches the config it loaded, so starting a second instance hot-restarted the first
  onto the SECOND's configuration; when that instance shut down and took its runtime port with it,
  the first was left dialling a port that no longer existed, socket still bound and every request
  hanging forever. Giving each instance its own ports did not help, because the collision was on a
  file path rather than a socket.

  The root now resolves through one function that honours `DEVFLARE_DIR`, so a Playwright suite can
  run beside a dev server in a single working tree:

  ```bash
  DEVFLARE_DIR=.devflare-e2e bunx --bun devflare dev --port 5990 --runtime-port 8788
  ```

  Unset, everything resolves exactly as before. The override applies uniformly — including build and
  deploy artifacts — so keep it set for the whole life of an instance.

### Patch Changes

- 0d3055f: Stop the `WARN inlineDynamicImports option is ignored because codeSplitting: false is set.`
  that rolldown printed on every `devflare dev` start-up.

  `resolveWorkerCompatibleRolldownConfig` always pins `codeSplitting: false` — a worker bundle
  is one file by definition — and the Durable Object bundler additionally asked for
  `inlineDynamicImports: true`. Rolldown treats the pair as contradictory, ignores the second
  option and warns once per bundled DO. The option was never load-bearing: with
  `codeSplitting: false` the dynamic imports are already folded into the single chunk, and the
  bundle rolldown writes is byte-identical either way (verified against rolldown 1.1.3, the
  version consumers resolve — this repo's own lockfile pins 1.0.0-rc.15, which predates the
  warning, so the noise only ever showed up downstream).

  The internal `inlineDynamicImports` parameter is gone. A user-supplied
  `rolldownOptions.output.inlineDynamicImports` is still stripped, as before, so it cannot
  reintroduce the warning.

## 1.0.0-next.70

### Patch Changes

- a53ad70: Rebuild the local runtime when it dies, instead of serving every request against a runtime that is gone.

  Miniflare runs the worker in a workerd child process, and that child can die on its own — devflare
  never initiates it, and nothing was watching for it. When it happened the dev server carried on as if
  nothing had: the coordinator stayed up, Vite kept serving, and every request failed to reach the
  bridge. SvelteKit apps surfaced this as `[devflare] Failed to create platform: WebSocket connection
failed` followed by a spurious "`<BINDING>` (D1/KV/R2) binding is missing" — each request first
  burning the bridge-connect retry budget, so the app got slower as well as broken. Nothing in the log
  said the runtime had gone, and the only way back was to restart `devflare dev`.

  `devflare dev` now probes the runtime for liveness (a plain TCP connect, every 2s; the measured
  downtime of a legitimate `setOptions` reload is ~150ms, well inside the ~4s it takes three consecutive
  failures to accumulate). A death is rebuilt through the same queue that serves config- and
  worker-driven reloads, so a rebuild can never race one, and the schema is re-applied afterwards
  because a rebuilt runtime starts empty unless storage is persisted. A runtime that will not come back
  is retried a bounded number of times and then reported plainly, so the underlying error stays visible
  instead of being buried under restart noise.

  Reloading is also no longer able to talk to a corpse: `setOptions` is only used when the runtime
  answers, and a runtime that does not is discarded and rebuilt.

  `devflare workspace dev` builds its shared Miniflare on a separate path and is NOT covered by this —
  it has the same exposure, and wiring the same watchdog in is a follow-up.

## 1.0.0-next.69

### Patch Changes

- 2b42355: Stop a retried bridge connect from tearing down the connection it just established,
  and stop the SvelteKit handle from blaming a request's own error on the platform.

  **`BridgeClient` — a superseded socket could dismantle the live connection.** A refused
  socket rejects on `error` but stays alive until its `close` arrives, so a caller that
  retries in between replaces `this.ws` while the old socket is still wired to its
  handlers. Those handlers were unconditional: the abandoned socket's `close` ran
  `handleDisconnect()` — clearing `isConnected`, dropping the codec and rejecting every
  in-flight call on the connection that had just replaced it — while a late `open`
  installed a second codec over the live one, and either could clear another attempt's
  in-flight marker. The connect timeout, too, closed whichever socket was current rather
  than the one that attempt opened. Every handler now acts only while its own socket is
  still the client's, and settles its own attempt. Overlapping attempts were rare when a
  request connected once; `connectBridgeWithRetry` (added in the previous release) retries
  ~20 times inside a single request, which makes them routine — so a bridge that blinked
  during an HMR reload could leave the client wedged rather than reconnected.

  **`devflare/sveltekit` — the platform fallback caught the whole request.** The `try` in
  `handle`/`createHandle` spanned both `createDevflarePlatform()` and `resolve(event)`, so
  an error thrown anywhere downstream was logged as `[devflare] Failed to create platform`
  — hiding the real cause behind a wrong diagnosis — and the request was then re-run via
  the fallback. That re-run repeated every side effect the first pass had already
  performed, and ran outside the request context devflare had established for it, so
  `getContext()`/`env()` throw during the retry. The fallback is now scoped to building the
  platform: a request that fails on its own merits propagates, once. A genuine platform
  failure still falls through to an unbridged `resolve()` exactly as before.

## 1.0.0-next.68

### Patch Changes

- 0b7ebc9: Ride out a transient bridge outage when creating the SvelteKit dev platform, so a
  worker reload no longer 500s in-flight requests with a missing binding.

  `createDevflarePlatform` connected to the bridge with a single attempt: the moment
  the bridge socket was refused — which happens for a fraction of a second on every
  HMR worker reload, config change, or brief coordinator restart — `connect()`
  rejected, the SvelteKit handle caught it and fell through **without** setting
  `event.platform`, and the request 500s with "`<BINDING>` (D1/KV/R2) binding is
  missing". Because the platform isn't cached when an app uses local binding shims
  (e.g. an R2 binding), this hit essentially every request that landed in a reload
  window, making the errors feel constant during development.

  The connect now retries for a short bounded window (`connectBridgeWithRetry`,
  default ~3s at 150ms intervals) so the reconnect lands and the request proceeds
  with its bindings intact. A bridge that is genuinely down still surfaces the error
  promptly once the budget is spent, so a real misconfiguration fails fast rather
  than hanging every request.

## 1.0.0-next.67

### Patch Changes

- cd794ad: Fix `devflare workspace dev` crashing at startup for any app that owns a Durable Object.

  The workspace coordinator namespaces every co-hosted worker as
  `${appName}/${workerName}` to keep two apps' `gateway`/main/DO workers distinct in
  the one shared instance. workerd tolerates `/` in plain service/worker names, but
  a Durable Object whose host-worker (script) name contains `/` makes the runtime
  abort at `miniflare.ready` with an uncatchable `*** std::terminate() called with
no exception` — so a workspace containing any DO app (very common: a SvelteKit +
  Worker monorepo whose Worker owns a DO) never booted.

  The namespace separator is now `-` (the canonical Cloudflare worker-name
  character, safe in every workerd context — service names, DO script names, DO
  uniqueKeys, and the persist paths derived from them). Because worker/app names are
  charset-unrestricted, a new guard in the merge turns the (now theoretically
  possible) rare name collision into a loud, actionable error instead of a silently
  half-wired instance. Added unit coverage (no `/` in any namespaced name; the
  collision guard) and an integration test that boots a DO-owning app in a workspace
  and calls the DO through its direct socket.

## 1.0.0-next.66

### Minor Changes

- 69a9d38: Add `devflare workspace dev` — run several apps in ONE Miniflare with live-shared bindings.

  Two apps that bind the same D1/KV/R2/Durable Object id share one managed resource
  in production, but under per-app `devflare dev` each app gets its own Miniflare
  (its own `workerd` process), so a write by one is invisible to the other — and a
  shared persist dir cannot fix it (each process keeps its own storage snapshot and
  they contend for the SQLite file). Sharing **live** state requires co-hosting the
  workers in a single instance.

  `devflare workspace dev` does exactly that. It reads a new opt-in
  `devflare.workspace.ts` manifest, prepares each app with the same pipeline
  `devflare dev` uses, and merges their `buildMiniflareDevConfig` worker sets into
  **one** Miniflare instance. Workers that bind the same id then resolve to one live
  store (Miniflare dedupes storage services by binding id). Each app keeps its own
  browser origin via a per-app Miniflare direct socket (`unsafeDirectSockets`), so
  the cross-origin split (e.g. `ui.localhost` ↔ `api.ui.localhost`) is preserved;
  Vite apps are spawned as children pointed at the shared instance's bridge.

  ```ts
  // devflare.workspace.ts
  import { defineWorkspace } from "devflare";

  export default defineWorkspace({
    apps: [
      {
        config: "./apps/api/devflare.config.ts",
        port: 8789,
        env: { DOC_API_DEV_SEED: "1" },
      },
      {
        config: "./apps/web/devflare.config.ts",
        vite: true,
        vitePort: 5173,
        bridgePort: 8788,
      },
    ],
    shared: { d1: ["PLATFORM_DB"], r2: ["MEDIA"] },
  });
  ```

  ```bash
  devflare workspace dev            # one Miniflare, all apps, shared bindings
  devflare workspace dev --no-persist
  ```

  New public API: `defineWorkspace()` (plus `WorkspaceManifest`/`WorkspaceManifestInput`/`WorkspaceApp`
  types). D1 migrations run once per app against the shared store (the migration
  ledger dedupes shared files); an optional `shared` block asserts the intended
  binding ids match across apps and errors loudly if they don't.

  This is strictly additive: the per-app `devflare dev` path is byte-for-byte
  unchanged, and `DEVFLARE_PERSIST_DIR` remains file-colocation only. Worker/DO hot
  reload inside the shared instance is not wired yet (restart to pick up worker
  source changes); Vite children keep their own HMR.

## 1.0.0-next.65

### Patch Changes

- 844e4e1: feat: DEVFLARE_PERSIST_DIR env override for the dev-server persist directory (share one persist dir across multiple workers in local multi-worker dev)

## 1.0.0-next.64

### Patch Changes

- 03d550c: Fix multi-`Set-Cookie` corruption when a response is relayed through the dev
  bridge.

  When a Durable Object or service-binding `fetch()` response set **more than one**
  cookie (e.g. a session cookie plus a CSRF cookie), the bridge flattened the
  response headers with `Headers.entries()`/`forEach()`. Per the Fetch spec's
  sort-and-combine, those APIs fold multiple `Set-Cookie` headers into a single
  comma-joined value, so the browser received one corrupted
  `Set-Cookie: a=1; Path=/; SameSite=Lax, b=2; Path=/; HttpOnly` — the second
  cookie was lost and the first mangled. This bit any response relayed via a
  service-binding or DO `fetch` through the local bridge whenever the gateway ran
  under a compatibility date before `2023-08-01` (where workerd still combines
  `Set-Cookie` and has no `getSetCookie()`).

  The bridge now enumerates `Set-Cookie` separately and carries each value as its
  own entry through serialize → deserialize (reconstructed with `append`, never a
  join), so every cookie survives byte-faithfully with all attributes intact. It
  reads cookies via the standard `Headers.getSetCookie()` and falls back to
  workerd's legacy `getAll('set-cookie')`; when a runtime exposes neither, the
  combined value is preserved verbatim rather than dropped. Both the workerd
  gateway (`GATEWAY_RUNTIME_JS`) and the host-side (`server.ts`) serialization
  paths are fixed, for `Request` and `Response` alike. Single-cookie and
  non-cookie headers are unchanged.

## 1.0.0-next.63

### Patch Changes

- e8cd40f: Fix `devflare dev`: forward app-route WebSocket upgrades to the app worker.

  In worker mode the dev gateway runs as the entry worker (`routes: ['*']`) with
  the app (e.g. SvelteKit) worker as a service binding. A browser opening
  `new WebSocket('/api/doc/:id/subscribe')` — whose handler does
  `return stub.fetch(clientUpgradeRequest)` and returns the Durable Object's `101`
  — never reached that handler: the gateway hijacked **every** unmatched WebSocket
  upgrade into its in-worker bridge RPC socket. The socket appeared to upgrade
  (`101`), but the app route never ran, so a DO's hibernation broadcast never
  crossed tabs and a second concurrent connection could not share the DO instance.

  This is distinct from the programmatic `stub.connect()` path fixed in the prior
  release; it is the path a Worker/SvelteKit route takes when it forwards a client
  WebSocket upgrade to a DO.

  The gateway now forwards an unmatched WebSocket upgrade to the app worker and
  passes its response through when the app answers with a genuine upgrade
  (`101` + a `webSocket`), so `stub.fetch(clientUpgradeRequest)` reaches the DO and
  its client socket streams back to the browser — two tabs then share one DO
  instance and `ctx.getWebSockets()` broadcasts (and `webSocketClose` leave frames)
  work. It falls back to the bridge RPC socket only when the app does not answer
  with an upgrade (the bridge client path, which exists only when there is no app
  worker). The `/_devflare/do-ws` connect() path, configured `wsRoutes`, and the
  native DO RPC path are unchanged.

## 1.0.0-next.62

### Patch Changes

- 4477cc9: Fix `devflare dev`: relay a Durable Object's WebSocket-hibernation cross-socket
  broadcast.

  Two WebSocket clients connecting to the SAME DO instance
  (`env.DOC_ROOM.getByName(id)` twice) could not see each other's messages when the
  DO used the hibernation API (`ctx.acceptWebSocket()` with the runtime-dispatched
  `webSocketMessage`/`webSocketClose` handlers and a `ctx.getWebSockets()`
  broadcast). The upgrade succeeded (`101`) and both sockets landed on one instance
  (`ctx.getWebSockets().length` reached 2), but `webSocketMessage` never fired, so
  a frame sent by one client was never delivered to the other.

  Root cause: the bridge gateway pumped the DO's WebSocket **in-process** (it called
  `stub.fetch(upgrade)` and drove the returned client socket with
  `accept()`/`send()`). An in-process-pumped partner socket does not trigger
  workerd's hibernation dispatch — only a genuine inbound connection does. The
  `devflare/test` gateway had no DO WebSocket handler at all, so `stub.connect()`
  hung there.

  Durable Object `connect()` now opens a real pass-through WebSocket to a new
  `/_devflare/do-ws` gateway endpoint, which forwards the upgrade to the DO and
  returns its `101` response verbatim (the same pattern the browser WebSocket routes
  already use). miniflare then wires the inbound connection to the DO's client
  socket, so the runtime dispatches the hibernation handlers and delivers
  `ctx.getWebSockets()` broadcasts across every connected client — exactly as on
  real Cloudflare. Both the `devflare dev` and `devflare/test` gateways are covered.
  The single-socket WebSocket path, the legacy in-process relay (`createWsProxy`),
  and the native DO RPC path are unchanged.

## 1.0.0-next.61

### Patch Changes

- 50c14ab: Fix `devflare dev`: bridge Durable Object RPC **method** calls (e.g.
  `stub.push(arg)`, `stub.pull(since)`) when the DO also defines a custom `fetch()`
  handler.

  The local dev gateway routed every DO method call through the DO's `fetch()`
  using an internal `_rpc` convention. A DO that `extends DurableObject` and
  overrides `fetch()` — for example a websocket-only handler that returns `426`
  for non-upgrade requests — received that probe on its own `fetch()`, returned a
  non-JSON body, and the call failed with a bogus `... is not valid JSON` error.

  The gateway now dispatches method calls natively (`stub[method](...args)`) —
  exactly as on real Cloudflare, and matching what `devflare/test` already did —
  and only falls back to the `_rpc` fetch convention for Durable Objects that are
  not RPC-enabled. The `.fetch()`/WebSocket bridge paths are unchanged and still
  reach the user handler.

## 1.0.0-next.60

### Minor Changes

- 3e27fa5: R2 presigned PUT/GET URLs with full dev/prod symmetry: `presignR2Put(env, binding, key, options)` and `presignR2Get(env, binding, key, options)` (exported from `devflare/runtime`, worker-safe).

  - **Production**: mints a real S3 SigV4 presigned URL against `https://<accountId>.r2.cloudflarestorage.com/<bucket>/<key>` (via `aws4fetch`), reading R2 S3 credentials from `env` (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — set them as Worker secrets) or from `options.credentials`. The bucket name behind a binding resolves automatically from the new `DEVFLARE_R2_BUCKETS` var that `compileConfig` injects at deploy time from `bindings.r2` (explicit user var of the same name wins; `options.bucketName`/`options.jurisdiction` override per call).
  - **Local dev + test harness**: mints a URL against a new signed gateway endpoint (`/_devflare/r2/presigned/<binding>/<key>`) served by every devflare gateway (dev server, `startMiniflare`, `createTestContext`). A per-boot HMAC secret is wired automatically (`DEVFLARE_R2_PRESIGN_SECRET`/`DEVFLARE_R2_PRESIGN_ORIGIN` env vars — injected into the Vite process, all Miniflare workers, and the test env). The endpoint enforces the same guarantees a real presign gives — signature, expiry, method, content type, exact `contentLength`, and `maxSizeBytes` — plus permissive CORS, so browser uploads and quota logic behave identically in dev, test, and prod.
  - `MiniflareInstance` (from `startMiniflare`) gains `r2Presign: { origin, secret } | null` for programmatic/test presigning.
  - Enforcement notes: `contentType` and `contentLength` are cryptographically enforced in both environments; `maxSizeBytes` is enforced locally but real R2 presigned PUTs cannot enforce an upper bound — pass `contentLength` when the size is known and confirm with a server-side `head()` before committing quota.

## 1.0.0-next.59

### Patch Changes

- cd9efe6: Add the `server.publicUrl` local-dev knob.

  `publicUrl` is the public-facing URL the local dev runtime advertises for itself
  (served on Miniflare's `/core/public-url` loopback; otherwise the runtime entry
  URL) — set it when the dev runtime sits behind a reverse proxy, tunnel, or custom
  domain so the Worker reports the externally-visible origin. It maps to Miniflare's
  `publicUrl` and is the final user-facing `CoreSharedOptions` knob, a sibling of the
  already-wired `upstream`/`cf`/`liveReload`. Local-dev only — no deploy effect (no
  wrangler analogue).

## 1.0.0-next.58

### Minor Changes

- 0ad0536: Fix route flags being emitted on the wrong route type, and add the remaining
  local-dev `server` knobs.

  - **Route `enabled` / `previews_enabled`** are valid only on a **custom-domain**
    route — wrangler's `zone_id` / `zone_name` route shapes are
    `additionalProperties: false` and reject them. Devflare now rejects them at
    config-parse time on non-custom-domain routes (with a clear error) and emits
    them only for custom-domain routes, so a config that validates locally is
    deploy-valid (previously `{ pattern, zone_id, enabled: true }` parsed but
    failed at deploy).
  - **`server.inspectorHost`**, **`server.verbose`**, and **`server.logRequests`**
    are now accepted on the dev `server` config and threaded into Miniflare's
    shared options — the remaining user-facing local-dev knobs alongside
    `https`/`inspectorPort`/`upstream`/`liveReload`/`cf`. Local-dev only, no deploy
    effect.

## 1.0.0-next.57

### Patch Changes

- 95b548f: Fix service bindings emitting an unsupported `environment` field. Wrangler's
  `services` config item is `additionalProperties: false` and addresses a target
  environment via the service **name** (`<worker_name>-<environment_name>`), not a
  separate `environment` field — so a config that set `environment` on a service
  binding compiled to a wrangler config that fails deploy validation. The
  ergonomic `environment` input is kept, but it is now **folded into the emitted
  `service` name** (`<service>-<environment>`) instead of emitted as a separate
  field, so local validation once again matches a deploy-valid config. (Local
  Miniflare wiring already used the base service name — environments are a deploy
  concept.)

## 1.0.0-next.56

### Minor Changes

- 50a2474: Model the Durable Objects binding `environment` sub-field. A cross-worker DO
  binding (`scriptName` set) may now carry `environment` — the service-environment
  of the target script — which compiles to wrangler's
  `durable_objects.bindings[].environment`. Previously the field was unmodeled and,
  because the DO binding predicate is not strict, a user-supplied `environment` was
  silently dropped before deploy (validate-locally ≠ deploy-valid). It is now
  threaded through normalization and emitted for cross-worker DOs only (a local DO
  without `scriptName` drops it). This brings per-binding `environment` support in
  line with wrangler across every binding type that accepts it (service bindings,
  dispatch-namespace outbound, and now Durable Objects).

## 1.0.0-next.55

### Patch Changes

- 0ba2da4: Fix `streamingTailConsumers` rejecting `environment` at config-parse time.
  Wrangler's `StreamingTailConsumer` accepts only `service` (`additionalProperties:
false`) — unlike `tailConsumers`, it has no `environment` field. The object form
  previously modeled an optional `environment` (mirrored from `tailConsumers`),
  which devflare accepted and compiled into the Wrangler config, so a config that
  set it validated locally but failed at deploy. `environment` is now removed from
  the streaming-tail schema, input type, and compiler output, so it is rejected up
  front with a clear error — keeping local validation equivalent to a deploy-valid
  config. (The regular `tailConsumers` `environment` field is unchanged.)

## 1.0.0-next.54

### Minor Changes

- 23650d8: Add two more local-dev `server` options, threaded into Miniflare's
  `CoreSharedOptions` alongside the existing `https`/`inspectorPort`/`upstream`:

  - `server.liveReload` — inject Miniflare's in-browser live-reload script so the
    page auto-refreshes when the dev runtime reloads (complements Devflare's own
    source watcher).
  - `server.cf` — override the local `request.cf` (`IncomingRequestCfProperties`):
    `false` omits it, a string is a path to a JSON file, and an object injects
    custom cf metadata (colo, country, TLS, bot management, …) for testing cf-aware
    code under `devflare dev` without Cloudflare.

  Both are local-dev only with no deploy effect.

## 1.0.0-next.53

### Minor Changes

- fb5dff4: Bring the `sendEmail` binding to full pure-offline test parity. `createOfflineEnv()`
  and `createMockEnv({ sendEmail })` now auto-wire a deterministic
  `createMockSendEmail()` — a recording SendEmail mock that captures every
  dispatched message into `.sentEmails` while enforcing the configured
  sender/destination allow-lists — so `env.MY_EMAIL.send(...)` is assertable in
  pure unit tests without Miniflare. `describeOfflineSupport('sendEmail')` is now
  classified `offline-native` (previously it fell through to a false
  `remote-boundary`). `createMockSendEmail` and the underlying
  `createLocalSendEmailBinding` are exported from `devflare/test`. This was the last
  mockable binding without offline auto-wiring; every binding family is now both
  auto-wired offline and classified in the support matrix.

## 1.0.0-next.52

### Minor Changes

- 848e41f: Add a read-only `devflare productions deployments` subcommand that lists a
  Worker's full chronological deployment history (deployed-at, deployment id,
  strategy, per-version traffic split, source, triggered-by, and message) via the
  already-wired account API — the same read path `productions list` / `versions`
  use, with no new write surface. Previously only the latest deployment summary
  (`list`) and per-version timestamps (`versions`) were exposed.

  Also documents the deploy-only `observability`, `placement`, and `limits`
  top-level config keys in the Cloudflare support matrix (they were already
  modeled and compiled; only their support tier was undocumented).

## 1.0.0-next.51

### Minor Changes

- 804bc79: Close the remaining Cloudflare config-coverage gaps found by a fresh
  dependency-grounded re-investigation (wrangler 4.85.0 / miniflare 4.20260424.0 /
  workers-types 4.20260426.1). Each field mirrors an existing sibling and stays
  backward-compatible.

  Locally wired into dev/test Miniflare:

  - Queue producer `deliveryDelay` (→ `delivery_delay`).
  - Service binding `props` (object exposed to the target Worker via `ctx.props`).
  - `streamingTailConsumers` (→ `streaming_tail_consumers`, wired to Miniflare
    `streamingTails`, a full twin of `tailConsumers`).
  - `server` config now also accepts `https` / `httpsKeyPath` / `httpsCertPath` /
    `inspectorPort` / `upstream` (local HTTPS dev, custom inspector port, upstream).
  - Cache API contents now persist across dev-server restarts (`cachePersist`).
  - New dev/test-only `outboundService` option to route a Worker's outbound
    `fetch()` to a named service for local cross-service testing.

  Compiled for deploy:

  - Queue consumer `visibilityTimeoutMs` (→ `visibility_timeout_ms`).
  - Top-level `complianceRegion` (`'public' | 'fedramp_high'`).
  - Top-level `workersDev` toggle (was hardcoded `true`; still defaults to `true`).
  - Custom-domain route `enabled` / `previewsEnabled`.
  - `sendEmail` binding `remote` flag — emitted for deploy; Miniflare has no local
    `remote` for `send_email`, so it is a deploy-time directive (stripped locally,
    same as mTLS).

  Legacy Worker `site` (static assets) is documented as passthrough-reachable via
  `wrangler.passthrough` (superseded by `assets`).

## 1.0.0-next.50

### Patch Changes

- f1209e4: Fix the typed `env` and `vars` runtime proxies so they are assignable to an
  augmented `DevflareEnv` / `DevflareVars`. The proxy factory inferred its type
  parameter from the internal getter (`Record<string, unknown>`) instead of the
  exported type, so any consumer that declared `vars` (giving `DevflareEnv` /
  `DevflareVars` required keys) hit a type error when importing `env` / `vars`
  from `devflare/runtime`. The proxies now carry their declared types explicitly.

## 1.0.0-next.49

### Minor Changes

- 15fed0f: Add build-time safety checks and cron validation. Cron expressions are now
  validated against Cloudflare's 5-field grammar (`src/config/cron.ts`) at
  config-parse time (a `.superRefine()` on `triggers.crons`) and in
  `cf.scheduled.trigger(cron)`, so a typo like `cf.scheduled.trigger('* * *')`
  fails with an actionable message instead of silently passing. The explicit
  2-arg fetch-handler style requirement is now also checked at dev-start / `build`
  time (`validateFetchHandlerStyle()` in the shared worker-load chokepoint),
  reusing the exact same resolver and style markers as the request-time check —
  zero false positives, with the runtime check kept as the backstop. Finally, a
  successful **production** deploy prints a one-line hint that runtime secrets are
  set via `wrangler secret put` / the dashboard (devflare never sends secret
  values to Cloudflare); the hint never fires on preview or dry-run deploys.

## 1.0.0-next.48

### Minor Changes

- 49aad79: Add deploy-lifecycle parity. `devflare deploy --prod --percentage <n>` performs a
  gradual/canary rollout (uploads a new version with `wrangler versions upload`,
  then shifts `<n>%` of traffic to it via `wrangler versions deploy <id>@<n>`, with
  an optional `--version` to pin the version keeping the remainder) — production
  only, never shifting traffic on preview/dry-run. New `devflare tail` command
  streams a deployed worker's live logs over Cloudflare's tail API (`--format
pretty|json`, clean teardown on exit).

## 1.0.0-next.47

### Patch Changes

- e267951: Correct stale offline-support classifications. Durable Objects and Service
  bindings are no longer mislabelled "no offline support" — they run fully locally
  under `createTestContext()` (Miniflare executes the DO class / resolves the
  service binding), classified honestly as offline-native with the caveat that
  there is no pure in-memory `createMockEnv()` mock for them. (Vectorize was
  reclassified to an offline fixture in the previous release.)

## 1.0.0-next.46

### Minor Changes

- b3f6771: Close the test/offline DX gaps. New `createMockVectorize()` (in-memory vector
  store with cosine `query`, metadata filters, insert/upsert/delete/getByIds) and
  `createMockAnalyticsEngine()` (write-only recording stub) let you unit-test those
  bindings offline; Vectorize is reclassified to an offline fixture. New
  `cf.alarm.trigger()` fires a Durable Object `alarm()` handler in tests, the same
  way the runtime does. And `createOfflineBindings()` now auto-wires the KV/D1/R2/
  queues mocks when those bindings are declared without an explicit fixture, so
  `env.MY_KV` is bound offline instead of undefined (an explicit fixture still
  overrides).

## 1.0.0-next.45

### Minor Changes

- 54f4566: Wire deploy-modeled-only bindings into local development. Analytics Engine now
  binds in local dev (Miniflare's write-only no-op stub, so `writeDataPoint()` no
  longer throws), tail consumers are delivered locally when the consumer Worker is
  present in the same dev instance (the tail handler was already testable via
  `cf.tail.trigger()`), and the mTLS `remote` flag is forwarded to the local
  binding so deploy and local dev agree on the binding shape. Wired consistently
  across the dev server, the cross-process bridge, and the test context.

## 1.0.0-next.44

### Minor Changes

- 81b4c63: Add first-class support for three more Cloudflare bindings: **Stream**
  (`bindings.stream`), **VPC** (`bindings.vpcServices` / `bindings.vpcNetworks`),
  and **Flagship** (`bindings.flagship`). Each is schema-validated, compiled to the
  matching wrangler keys (`stream`, `vpc_services`, `vpc_networks`, `flagship`),
  typed on the generated `env`, and documented in the support matrix. Stream runs
  locally through Miniflare with a deterministic pure mock (`createMockStreamBinding`)
  for hosted operations; Flagship has a configured-value pure mock
  (`createMockFlagshipBinding`) — its local Miniflare plugin returns call defaults,
  not evaluated flags; VPC services/networks are a remote boundary (Miniflare only
  proxies them) testable via a custom fake injected through `createMockEnv`.

## 1.0.0-next.43

### Minor Changes

- feab91d: Model the `remote` flag and preview/jurisdiction/migration fields on the core
  resource bindings. KV, D1, R2, queue producers, and service bindings now accept
  `remote?: boolean` (use the real remote resource during local dev), and KV
  (`previewId`), D1 (`previewDatabaseId`, `migrationsTable`, `migrationsDir`), and
  R2 (`previewBucketName`, `jurisdiction`) accept their preview/jurisdiction/
  migration fields — all compiled to the matching wrangler keys. R2 buckets and
  queue producers now accept an object form (`{ bucketName | queue, remote, … }`)
  in addition to the existing string shorthand, which keeps working unchanged.

## 1.0.0-next.42

### Patch Changes

- 6fab0de: Resolve a dependency's `package.json` without going through its `exports` map.
  The CLI's type generation (and other package-specifier resolution, e.g. for
  cross-package Durable Objects) read `<package>/package.json` via export-enforcing
  resolution, which throws `ERR_PACKAGE_PATH_NOT_EXPORTED` for any package that
  doesn't list `./package.json` in its `exports`. It now finds the package's own
  `package.json` via a `node_modules` directory walk first, so such packages
  resolve correctly.

## 1.0.0-next.41

### Patch Changes

- db98dd9: Declare `typescript` as a runtime dependency. The `devflare/test` and
  `devflare/vite` entrypoints (and the CLI's worker transforms) import the
  TypeScript compiler at runtime, but it was only listed under `devDependencies`,
  so a real consumer install resolved it only by accident inside this monorepo and
  failed (`Cannot find package 'typescript'`) elsewhere. The dist verifier now
  also asserts every package the bundle imports is a declared dependency, so this
  class of gap is caught before publish.

## 1.0.0-next.40

### Patch Changes

- d08f0c4: Fix unimportable published bundles. The JS build is now produced by rolldown
  instead of `bun build`, whose bundler miscompiled the package's re-export
  barrels (it emitted `export { x }` with no binding, so importing `devflare`,
  `devflare/runtime`, `devflare/test`, and other entrypoints threw
  `Export 'x' is not defined in module` under node). Declaration files now also
  carry explicit relative-import extensions so the types resolve under
  `node16`/`nodenext`, not only `bundler`. A new post-build step loads every
  published entrypoint under node before publishing, so an unimportable bundle can
  never ship again.

## 1.0.0-next.39

### Patch Changes

- bef00b5: Test & CI quality hardening:

  - Fix a user-facing `NaN` in four test-helper error messages: a stray unary `+`
    before a template literal made `defineXHandler`-not-found errors print
    `...\nNaN` instead of the expected-signature hint (`src/test/scheduled.ts`,
    `email.ts`, `queue.ts`, `tail.ts`).
  - Promote four structural lint rules from warning to error now that the codebase
    is clean of them (`noBannedTypes`, `noAssignInExpressions`,
    `noShadowRestrictedNames`, `noImplicitAnyLet`) — guarding against regressions
    like an accidental `any` `let` or a global-shadowing name. (`useConst` stays a
    warning: its three remaining hits are deferred-assignment values captured by a
    closure before assignment, where `const` is unsafe.)
  - The container integration test no longer reports a silent green pass when no
    container engine is present — it now properly skips, so green never implies the
    real-engine path ran.
  - Add focused unit tests for the dev-server reload queue (debounce/coalescing,
    error isolation) and the test-context binding-hint extractor.
  - Clearer signals for known limitations: the off-Bun service/DO bundling fallback
    now names the affected worker and the consequence; the mock queue consumer's
    unreachable `failed` path is accurately documented; and the integration
    port-allocation helper no longer hands the same ephemeral port to two
    back-to-back callers in one process.

## 1.0.0-next.38

### Patch Changes

- c813821: Make the Cloudflare support documentation accurate and surface offline-binding gaps:

  - Reconcile the docs-site support labels with the authoritative support matrix:
    Hyperdrive, Browser Rendering, Worker Loaders, Images, Media Transformations,
    and Analytics Engine are now marked **Limited** (each has a code-backed local
    gap — e.g. Hyperdrive `connect()` and Worker Loaders `getDurableObjectClass()`
    throw) instead of overstating them as Full.
  - Correct the matrix's Analytics Engine classification: it is **not** an inherent
    remote-only boundary — it is simply not yet wired into the local Miniflare
    worker (Miniflare's native plugin is a write-shape-only no-op).
  - Document that Static Assets (`assets`) and cross-worker Tail consumers
    (`tailConsumers`) are compiled for deploy but not served/delivered locally, and
    that Cron triggers' scheduled handlers are locally invokable via the test layer
    (distinct from the wired `files.tail` handler surface).
  - `createOfflineEnv()` / `createOfflineBindings()` now report core storage
    bindings (KV/D1/R2/Queues/Durable Objects/Services) that are present in config
    but only available via `createTestContext()` as explicit `missingFixtures`
    entries, instead of leaving `env.X` silently `undefined`.

## 1.0.0-next.37

### Patch Changes

- cd82c4e: Fix the Durable Object WebSocket relay through the live dev gateway, and harden
  proxied-response limits:

  - **DO WebSocket `stub.connect()` was broken in both directions.** The live
    gateway (`gateway-runtime.ts`) and the bridge client disagreed on the WS-data
    wire format: the client sent/expected binary `WsData` frames while the gateway
    only read string frames inbound and emitted a JSON `ws.data` envelope outbound,
    so every payload was silently dropped. The gateway now speaks the same binary
    `WsData` frame format as the client (matching `wire.ts`/`server.ts`) in both
    directions, honoring the TEXT flag. Added an end-to-end integration test that
    round-trips binary (both directions) and a text frame through the real gateway.
  - **Oversized proxied responses now throw a clear error** instead of being
    silently truncated. DO and service-binding `fetch()` responses reached through
    the bridge are delivered inline over the WebSocket and are capped at 512 KB
    (workerd's ~1 MB message limit); a larger body now throws, with the boundary
    documented in the Cloudflare support matrix. Large R2 objects remain exempt
    (HTTP transfer side-channel).
  - The gateway handshake now advertises only the capabilities it actually
    implements end-to-end (`ws-relay`, `http-transfer`); `streams` is no longer
    advertised since proxied responses are inlined, not streamed.

## 1.0.0-next.36

### Patch Changes

- 0b47000: Docs & contract-honesty fixes:

  - The README `devflare/config` row listed ~40 names that the lightweight config
    entry never exported; it now lists the real surface (`defineConfig`, `env`,
    `preview`, `ref`). The doc-integrity guard that should have caught this was
    validating the wrong module (`src/config` instead of `src/config-entry`) — now
    fixed, plus a new reverse guard asserts the exhaustively-listed entrypoints
    document every public export, and a guard checks every README `/docs/` link
    resolves to a real slug.
  - Document the previously-undocumented `vars` export (and the config error
    classes) on the `devflare` row; note that `devflare/vite` re-exports Vite's
    types (so type-checking it needs `vite` installed); fix two broken README
    `/docs/` links; add `files.tail` to the full config examples.
  - Align `DEFAULT_BRIDGE_PORT`/`DEFAULT_HTTP_PORT` to the real dev runtime ports
    (8787/8788) — the bare bridge-client auto-connect fallback pointed at a dead
    8686 port.
  - Remove the contradictory orphan `event` control-message shape from the v2 aux
    vocabulary before the wire surface freezes (the live consumer uses the
    `EventMsg { topic, data }` shape); drop stale "to be implemented" comments from
    the CLI dispatcher; clarify that `test:coverage` is unit-only.

## 1.0.0-next.35

### Patch Changes

- e7b82e3: Packaging & release hygiene:

  - Ship a real MIT `LICENSE` file (the manifest declared `"license": "MIT"` but no
    license text was distributed) and populate the previously-empty `author` field.
  - Add a `SECURITY.md` vulnerability-reporting policy.
  - Fix the published CLI to run on Node: the `bin` shebang was `#!/usr/bin/env bun`
    while `engines` declared Node ≥20 support — a Node-only global install couldn't
    start. The built `dist` uses no Bun-only runtime APIs (verified running under
    Node), so the shebang is now `#!/usr/bin/env node` and both runtimes are honored.
  - Add the `"./package.json"` subpath export so resolver/metadata tooling can read
    it (the `exports` map otherwise blocks `require('devflare/package.json')`).
  - Declare `"sideEffects": false` to let consumer bundlers tree-shake devflare
    (the public modules carry no load-bearing import side effects).

## 1.0.0-next.34

### Patch Changes

- 3f9f0d7: Phase F — architecture & docs close-out. Documentation now correctly describes
  `files.tail` as a public config key (auto-discovers `src/tail.ts` when unset,
  accepts a custom path, or `false` to disable) alongside the other handler
  surfaces, and the watched dev-reload root lists include tail. Adds a clarifying
  note that the phased `resolveResources({ phase })` seam is the canonical
  resource-resolution path and the remaining env-overlay-only callers are by
  design. Removes a stale test-helper reference in the binding-hints comment.

  Internal: the lint gate no longer fights `changeset version` over `package.json`
  (its JSON writer multi-lines arrays that biome's formatter would re-collapse), so
  CI stays green on the commit after every release bump.

## 1.0.0-next.33

### Patch Changes

- e27dd17: Fix default service-binding RPC worker discovery: `resolveServiceBindings` /
  `findDefaultServiceWorkerEntrypoint` now also resolve a package's root-level
  `worker.{ts,js}` (not only `src/worker.{ts,js}`), so a referenced worker that
  keeps its entrypoint at the package root exposes its default RPC surface in
  local tests and dev. (Also: internal quality gates — biome lint is now enforced
  on the published package and releases are gated on typecheck + unit tests.)

## 1.0.0-next.32

### Patch Changes

- 38f576f: Clarify the Cloudflare permission-group display-name fallback warning: it now
  points maintainers at `refresh-permission-groups` (which regenerates the verified
  ids) instead of asking them to hand-edit the generated id map. Also adds a deploy
  & secrets maturity guide (auto-provisioning matrix, partial-deploy orphan
  behavior, secrets boundary, per-environment scoping, permission-group refresh).

## 1.0.0-next.31

### Minor Changes

- dcc56e7: Add three first-class top-level Cloudflare deploy-policy config options: `logpush`, `uploadSourceMaps`, and `keepVars` (all `boolean`).

  - `logpush` — send Trace Events from this Worker to Workers Logpush (does not create a Logpush job). Compiles to the Wrangler `logpush` key.
  - `uploadSourceMaps` — include source maps when uploading this Worker. Compiles to the Wrangler `upload_source_maps` key.
  - `keepVars` — keep dashboard-managed vars when Wrangler deploys this Worker (default `false`). Compiles to the Wrangler `keep_vars` key.

  All three are per-environment overridable like other deploy-surface scalars. They previously required `wrangler.passthrough`.

## 1.0.0-next.30

### Minor Changes

- 3cd03ab: Phase B — close the unfinished bridge/shim code paths:

  - **Large response bodies over the bridge**: oversized Response bodies (>512 KB)
    now stream over the binary channel chunked into ≤512 KB frames (under
    workerd's ~1 MB WebSocket message limit) and round-trip byte-identically,
    including bodies over 2 MB. Oversized request bodies throw a clear, actionable
    error (the local gateway has no streamed-request-body consumer).
  - **Durable Object `namespace.jurisdiction()`** now threads the jurisdiction
    through to the wire instead of silently dropping it.
  - **Bridge event subscriptions**: `client.on(topic, cb)` registry is wired
    (consumer side; no gateway emits `event` frames yet).
  - **R2 multipart upload** is now fully implemented in the test mock
    (`createMultipartUpload`/`uploadPart`/`complete`/`abort`), composing parts into
    the object store so `r2.get()` resolves the completed object.
  - **Documented local limitations** (clear errors, not silent failures): Worker
    Loader dynamic Durable Object classes (injectable stub), `startTls()` on the
    DO WebSocket proxy, and Hyperdrive raw `connect()` (use `connectionString`).
    The two Hyperdrive shims are de-duplicated into `src/shims/local-hyperdrive.ts`.

## 1.0.0-next.29

### Minor Changes

- db83da3: Remove the `@deprecated ContextUnavailableError` alias. Its rich
  `nodejs_compat`-mentioning message is now produced by the canonical
  `ContextAccessError` via the new `ContextAccessError.contextUnavailable()`
  factory, and the per-surface getters / `getContext()` throw that instead.

  Breaking removal (pre-1.0): code that imported `ContextUnavailableError` from
  `devflare/runtime` must switch to `ContextAccessError`. Code that caught
  `ContextAccessError` is unaffected — the removed alias was already a subclass,
  so the thrown instances are still `instanceof ContextAccessError`.

## 1.0.0-next.28

### Minor Changes

- 2303d83: Add `server` config option to set the `devflare dev` runtime instance host and port. Configure `server: { host, port }` in `devflare.config.ts` to control the address the local Miniflare runtime binds to. CLI flags (`--runtime-port`, `--runtime-host`) and environment variables (`DEVFLARE_RUNTIME_PORT`, `DEVFLARE_RUNTIME_HOST`) take precedence over the config value, which in turn overrides the `127.0.0.1:8787` default.
