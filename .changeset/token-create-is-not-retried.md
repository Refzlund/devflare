---
'devflare': patch
---

Creating an API token is no longer retried after a failure that may come after Cloudflare acted.
The API client retried every request on a network error, its timeout, or a 408/425/429/5xx
answer; for `POST /accounts/:id/tokens` a retry after Cloudflare had already made the token made a
second one whose secret nobody ever saw, and since token names may repeat, `devflare tokens --roll`
and `--delete` then acted on both.

`APIClientOptions` gains `retry: 'transient' | 'rate-limit-only'`. `transient` is the default and
keeps the old behaviour for every other request; `createAccountOwnedAPIToken` uses
`rate-limit-only`, which retries a 429 alone. When a create fails in a way that does not say whether
the token exists, `devflare tokens --new` says so and names the `--show` command that checks.
