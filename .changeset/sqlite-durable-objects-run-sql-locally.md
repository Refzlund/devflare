---
'devflare': patch
---

A Durable Object class listed in a migration's `new_sqlite_classes` now runs `ctx.storage.sql`,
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
