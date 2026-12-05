---
'devflare': patch
---

A Durable Object class listed in a migration's `new_sqlite_classes` now runs `ctx.storage.sql`
and `ctx.storage.transactionSync` under `createTestContext()` and `devflare dev`, as it does once
deployed. Until now Devflare asked Miniflare for SQLite-backed storage only for a class with a
`durable_object` container, so every other SQLite class had its SQL hidden locally
(`SQL is not enabled for this Durable Object class`) while the deploy, which already copies
`new_sqlite_classes` into the Wrangler config, had it on.

The migrations decide, replayed in order the way Miniflare replays them: within one migration,
deleted classes, then renamed ones, then `new_classes`, then `new_sqlite_classes`. So a SQLite
class renamed by a later migration keeps SQL under its new name, and a `new_classes` class keeps
SQL hidden, as it does on Cloudflare. A class behind the test harness's generated RPC wrapper is
matched by its configured name. A referenced worker's Durable Objects follow that worker's own
migrations, through a service binding or a cross-worker Durable Object ref.

A migration list that renames or deletes a class no earlier migration introduced still loads: the
class it names is simply not SQLite-backed locally, and the deploy remains where Cloudflare
refuses such a list.
