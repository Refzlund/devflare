---
'devflare': minor
---

`devflare tokens --new` can now make a token with exactly the permissions its job needs,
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
